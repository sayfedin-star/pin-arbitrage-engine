/**
 * tests/178-pr38-overnight-preflight-and-stage8-digest.test.mjs
 *
 * PR #38 Pillars 1B & 2 Behavioral & Static Hygiene Locks (`<= 490 NL`, LF-only, 0 `node:fs`, 0 public IPv4):
 *  1. `overnight-orchestrator.yml` (backup cron `17 3 * * *`, Stage 0 `preflight-guard`, Stage 6 `TRIGGER_SOURCE`,
 *     Stage 7 structured `notify-fanout` outputs, Stage 8 `overnight-digest` `if: always()`) + `github-workflow-schemas.mjs`
 *     + static hygiene rejections (including `workers/wake-shield/**` hardcoded machine ID ban).
 *  2. `.github/actions/notify-fanout/main.mjs` structured `$GITHUB_OUTPUT` emission across 2xx, cutoff, 502, timeout,
 *     and CLI subprocess failure (`fail-on-error: 'true'`).
 *  3. `scripts/overnight-preflight.mjs`: same-UTC-day atomic dedup (`wake_shield_cron` -> `github_schedule` skip ->
 *     `manual` bypass), dual `01:17:00Z` / `03:17:00Z` fallback slots for cron drift measurement, & heartbeat bootstrap.
 *  4. `scripts/overnight-digest.mjs`: live PG16 telemetry, DB + top-10 table growth deltas, all anomaly predicates
 *     (ZERO `daily_cap`), unified Markdown summary, audit persistence, guaranteed `finally` heartbeat cleanup &
 *     run-guard completion (incl. cancelled, fatal PG `42P01` & error paths), and SSRF/redirect/redaction webhook.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';

import { SsrfBlockedError } from '../src/lib/net-guard.mjs';
import { dispatchGitHubWorkflow, validateWorkflowChoiceInputs } from '../src/http/github-workflow.mjs';
import { OVERNIGHT_STATE_CACHE_KIND, readOvernightStageHeartbeat, writeOvernightDigestRow } from '../src/modules/overnight/overnight-state-store.mjs';
import { runNotifyFanoutForTest } from '../.github/actions/notify-fanout/main.mjs';
import { resolvePreflightTriggerContext, runOvernightPreflight } from '../scripts/overnight-preflight.mjs';
import { runOvernightDigest, validateAlertWebhookUrl, dispatchOvernightAnomalyWebhook } from '../scripts/overnight-digest.mjs';
import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import { EXPECTED_WORKFLOWS } from '../scripts/lib/workflow-hygiene-rules.mjs';
import { inspectStaticImportClosure } from '../scripts/check-module-dag.mjs';
import { createMockSql, loadWorkflowText, readTempFileText, withMockedGlobalFetch, withTempSyntheticRepo } from './helpers/mock-harness.mjs';

function makeAbortAwareNeverFetch() {
  return async (_url, init) => await new Promise((_, reject) => {
    const sig = init?.signal;
    let keepAlive = null;
    const fail = () => {
      if (keepAlive !== null) { clearTimeout(keepAlive); keepAlive = null; }
      reject(sig?.reason || new DOMException('The operation was aborted.', 'AbortError'));
    };
    if (sig?.aborted) { fail(); return; }
    keepAlive = setTimeout(fail, 30_000);
    sig?.addEventListener('abort', fail, { once: true });
  });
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

function createOvernightStateSql({
  manifests = [], resumeCounter = null, cookieStats = null,
  dbSizeBytes = 100 * 1024 * 1024, topTables = [], failDigestWrite = false, throwOnQuery = null
} = {}) {
  const store = new Map();
  const keyOf = (kind, country, fk) => `${kind}|${country}|${fk}`;
  const sql = createMockSql((q, vals) => {
    if (typeof throwOnQuery === 'function') throwOnQuery(q, vals);
    if (/INSERT INTO public\.trends_cache/i.test(q) && /ON CONFLICT[\s\S]*DO UPDATE[\s\S]*WHERE/i.test(q)) {
      const [kind, country, fk, rawPay, expIso, updIso] = vals;
      const k = keyOf(kind, country, fk);
      const row = { cache_kind: kind, country, filter_key: fk, payload: unwrapParam(rawPay), expires_at: expIso, updated_at: updIso };
      const existing = store.get(k);
      if (!existing || Date.parse(existing.expires_at) <= Date.parse(vals[6] || updIso) || ['cancelled', 'preflight_failed'].includes(String(existing.payload?.status || ''))) {
        store.set(k, row);
        return [{ payload: structuredClone(row.payload) }];
      }
      return [];
    }
    if (/INSERT INTO public\.trends_cache/i.test(q) && /ON CONFLICT[\s\S]*DO NOTHING/i.test(q)) {
      const k = keyOf(vals[0], vals[1], vals[2]);
      if (store.has(k)) return [];
      const row = { cache_kind: vals[0], country: vals[1], filter_key: vals[2], payload: unwrapParam(vals[3]), expires_at: vals[4], updated_at: vals[5] };
      store.set(k, row);
      return [{ payload: structuredClone(row.payload) }];
    }
    if (/INSERT INTO public\.trends_cache/i.test(q) && /ON CONFLICT[\s\S]*DO UPDATE/i.test(q)) {
      if (failDigestWrite && /^digest(?:_manual)?:/.test(String(vals[2] || ''))) throw new Error('transient digest write failure');
      const k = keyOf(vals[0], vals[1], vals[2]);
      const row = { cache_kind: vals[0], country: vals[1], filter_key: vals[2], payload: unwrapParam(vals[3]), expires_at: vals[4], updated_at: vals[5] };
      store.set(k, row);
      return [];
    }
    if (/UPDATE public\.trends_cache/i.test(q)) {
      const [patch, updatedAt, k, runFilter] = [unwrapParam(vals[0]), vals[1], keyOf(vals[2], vals[3], vals[4]), vals[5]];
      const row = store.get(k);
      if (!row) return [];
      const storedRunId = String(row.payload?.github_run_id || '').trim();
      if (runFilter && storedRunId && storedRunId !== runFilter) return [];
      row.payload = { ...row.payload, ...patch };
      row.updated_at = updatedAt;
      return [{ payload: structuredClone(row.payload) }];
    }
    if (/DELETE FROM public\.trends_cache/i.test(q)) {
      const [k, nowIso, runFilter] = [keyOf(vals[0], vals[1], vals[2]), vals[3], vals[4]];
      const row = store.get(k);
      if (!row) return [];
      if (runFilter) {
        const storedRunId = String(row.payload?.github_run_id || '').trim();
        if (Date.parse(row.expires_at) > Date.parse(nowIso) && storedRunId && storedRunId !== runFilter) return [];
      }
      store.delete(k);
      return [{ filter_key: vals[2] }];
    }
    if (/FROM public\.trends_cache/i.test(q) && /filter_key LIKE 'digest:%'/i.test(q)) {
      const [upper, excludeRun] = [String(vals[2] || ''), vals[3] ? String(vals[3]) : null];
      const matches = [...store.values()]
        .filter((r) => r.cache_kind === OVERNIGHT_STATE_CACHE_KIND && r.country === 'US' && r.filter_key.startsWith('digest:') && r.filter_key < upper)
        .filter((r) => !excludeRun || String(r.payload?.github_run_id || '') !== excludeRun)
        .sort((a, b) => b.filter_key.localeCompare(a.filter_key));
      return matches.length > 0 ? [structuredClone(matches[0])] : [];
    }
    if (/FROM public\.trends_cache/i.test(q) && /daily_pulse_manifest/i.test(q)) {
      const out = manifests.map((m, i) => ({
        cache_kind: 'daily_pulse_manifest', filter_key: `daily-pulse:m${i}`, payload: structuredClone(m), updated_at: m.created_at || '2026-12-23T02:00:00.000Z'
      }));
      if (resumeCounter) out.push({ cache_kind: 'daily_pulse_resume_count', filter_key: String(vals[1] || ''), payload: structuredClone(resumeCounter), updated_at: '2026-12-23T02:30:00.000Z' });
      return out;
    }
    if (/FROM public\.trends_cache/i.test(q)) {
      const row = store.get(keyOf(vals[0], vals[1], vals[2]));
      if (!row) return [];
      if (/expires_at >/i.test(q) && Date.parse(row.expires_at) <= Date.parse(vals[3])) return [];
      return [structuredClone(row)];
    }
    if (/FROM public\.workspace_cookie_pool/i.test(q)) {
      return [cookieStats || { total_cookies: 2, enabled_cookies: 2, healthy_count: 2, cooldown_count: 0, expired_count: 0, total_daily_requests: 120, max_cookie_daily_requests: 80 }];
    }
    if (/pg_database_size\(current_database\(\)\)/i.test(q)) return [{ db_size_bytes: dbSizeBytes }];
    if (/pg_total_relation_size\(c\.oid\)/i.test(q)) return topTables;
    return [];
  });
  return { sql, store };
}

async function buildLiveBaselineRepoMap() {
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

describe('178.1 Workflow Schemas, 17 3 * * * Backup Cron, Stage 0/8 Hygiene & Wake-Shield Machine ID Ban', () => {
  it('validates overnight-orchestrator dispatch schemas and enforces Stage 0/7/8 + wake-shield machine ID static locks', async () => {
    for (const origin of ['manual', 'wake_shield_cron', 'github_schedule']) {
      assert.deepEqual(
        validateWorkflowChoiceInputs('overnight-orchestrator.yml', { workspace_id: 'all', trigger_origin: origin, scheduled_for_utc: '2026-12-23T01:17:00.000Z' }),
        { ok: true }
      );
    }
    assert.equal(validateWorkflowChoiceInputs('overnight-orchestrator.yml', { trigger_origin: 'invalid_origin' }).ok, false);
    const ghEnv = { GITHUB_TOKEN: 'ghp_178_test_token', GITHUB_REPOSITORY: 'owner/pae' };
    await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
      const okDisp = await dispatchGitHubWorkflow(ghEnv, {
        workflowFile: 'overnight-orchestrator.yml',
        inputs: { workspace_id: 'all', trigger_origin: 'wake_shield_cron', scheduled_for_utc: '2026-12-23T01:17:00.000Z' }
      });
      assert.deepEqual([okDisp.ok, okDisp.status], [true, 204]);
      const badDisp = await dispatchGitHubWorkflow(ghEnv, { workflowFile: 'overnight-orchestrator.yml', inputs: { workspace_id: 'all', undeclared: 'x' } });
      assert.deepEqual([badDisp.ok, badDisp.status], [false, 400]);
    });

    const live = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.deepEqual([live.ok, live.workflowCount, live.dbJobCount, live.setupActionCount, live.errors.length], [true, 9, 25, 25, 0]);

    const ov = await loadWorkflowText('overnight-orchestrator.yml');
    assert.match(ov, /cron:\s*'17 3 \* \* \*'/);
    assert.match(ov, /TRIGGER_SOURCE:\s*'overnight'/);
    assert.match(ov, /OVERNIGHT_ALERT_WEBHOOK_URL:\s*\$\{\{\s*secrets\.OVERNIGHT_ALERT_WEBHOOK_URL\s*\}\}/);
    assert.match(ov, /if:\s*always\(\) && \(needs\.preflight-guard\.outputs\.should_run == 'true' \|\| needs\.preflight-guard\.result == 'failure' \|\| needs\.preflight-guard\.result == 'cancelled'\)/);

    const base = await buildLiveBaselineRepoMap();
    const cases = [
      ['reverted cron 17 1 * * *', { '.github/workflows/overnight-orchestrator.yml': ov.replace("'17 3 * * *'", "'17 1 * * *'") }, /17 3 \* \* \*/],
      ['missing preflight-guard', { '.github/workflows/overnight-orchestrator.yml': ov.replace(/\n  preflight-guard:[\s\S]*?(?=\n  # =+\n  # STAGE 1:)/, '\n') }, /missing Stage 0 inline job "preflight-guard"/],
      ['missing overnight-digest', { '.github/workflows/overnight-orchestrator.yml': ov.replace(/\n  # =+\n  # STAGE 8:[\s\S]*$/, '\n') }, /missing Stage 8 inline job "overnight-digest"/],
      ['overnight-digest gated by !cancelled()', { '.github/workflows/overnight-orchestrator.yml': ov.replace("if: always() && (needs.preflight-guard.outputs.should_run == 'true' || needs.preflight-guard.result == 'failure' || needs.preflight-guard.result == 'cancelled')", 'if: always() && !cancelled()') }, /without !cancelled\(\)/],
      ['kickoff-tail missing http_status output', { '.github/workflows/overnight-orchestrator.yml': ov.replace('      http_status: ${{ steps.kickoff.outputs.http_status }}\n', '') }, /must expose http_status output/],
      ['cookie secret leaked to overnight-digest', { '.github/workflows/overnight-orchestrator.yml': ov.replace('OVERNIGHT_ALERT_WEBHOOK_URL:', 'COOKIE_ENCRYPTION_KEY: ${{ secrets.COOKIE_ENCRYPTION_KEY }}\n          OVERNIGHT_ALERT_WEBHOOK_URL:') }, /overnight-digest.*COOKIE_ENCRYPTION_KEY/],
      ['hardcoded machine ID in wake-shield wrangler.toml', { 'workers/wake-shield/wrangler.toml': 'INSTABOX_MACHINE_ID = "m_agq2t32m5xv5joj67rqoze5h4u"\n' }, /workers\/wake-shield\/wrangler\.toml.*hardcoded production machine ID/],
      ['hardcoded machine ID in wake-shield src', { 'workers/wake-shield/src/scheduled-cron.mjs': "const ID = 'm_agq2t32m5xv5joj67rqoze5h4u';\n" }, /workers\/wake-shield\/src\/scheduled-cron\.mjs.*hardcoded production machine ID/]
    ];
    for (const [label, overrides, pattern] of cases) {
      await withTempSyntheticRepo('pae-178-hyg-', { ...base, ...overrides }, (root) => {
        assert.throws(() => verifyWorkflowVaultAndDualModeHygiene(root), pattern, `Expected rejection for: ${label}`);
      });
    }
  });
});

describe('178.2 Stage 7 notify-fanout Structured $GITHUB_OUTPUT Contract (2xx, Cutoff, 502, Timeout & CLI)', () => {
  it('writes bounded sanitized outputs before returning/exiting on 200, cutoff, 502, timeout, and real CLI fail-on-error', async () => {
    const closure = inspectStaticImportClosure('.github/actions/notify-fanout/main.mjs', process.cwd());
    assert.deepEqual(closure.visitedFiles, ['.github/actions/notify-fanout/main.mjs']);

    await withTempSyntheticRepo('pae-178-nf-', { 'o1.txt': '', 'o2.txt': '', 'o3.txt': '', 'o4.txt': '', 'o5.txt': '' }, async (dir) => {
      const secret = 'sec_nf_stage7_key_123';
      const baseEnv = {
        'INPUT_APP-PUBLIC-URL': 'https://app.hymum.com', 'INPUT_API-SECRET-KEY': secret,
        'INPUT_ENDPOINT': '/api/overnight/tail-drain/start?trigger_source=overnight_tail', 'INPUT_MAX-ATTEMPTS': '1', 'INPUT_FAIL-ON-ERROR': 'true'
      };
      const silent = { log() {}, error() {} };

      const f1 = path.join(dir, 'o1.txt');
      await runNotifyFanoutForTest({
        env: { ...baseEnv, GITHUB_OUTPUT: f1 }, logger: silent,
        fetchImpl: async () => new Response(JSON.stringify({ ok: true, stage: 'related_pins_drain', cutoff_reached: false, dispatched_count: 3, error_count: 0 }), { status: 200 })
      });
      assert.deepEqual(parseKvLines(await readTempFileText(f1)), {
        http_status: '200', tail_stage: 'related_pins_drain', cutoff_reached: 'false', dispatched_count: '3', error_count: '0', outcome_ok: 'true'
      });

      const f2 = path.join(dir, 'o2.txt');
      await runNotifyFanoutForTest({
        env: { ...baseEnv, GITHUB_OUTPUT: f2 }, logger: silent,
        fetchImpl: async () => new Response(JSON.stringify({ ok: true, stage: 'cutoff_reached', cutoff_reached: true, dispatched_count: 0, error_count: 0 }), { status: 200 })
      });
      assert.deepEqual(parseKvLines(await readTempFileText(f2)), {
        http_status: '200', tail_stage: 'cutoff_reached', cutoff_reached: 'true', dispatched_count: '0', error_count: '0', outcome_ok: 'true'
      });

      const f3 = path.join(dir, 'o3.txt');
      const r502 = await runNotifyFanoutForTest({
        env: { ...baseEnv, GITHUB_OUTPUT: f3 }, logger: silent,
        fetchImpl: async () => new Response(JSON.stringify({ success: false, stage: `newborn_rehunt\nevil=1 ${secret}`, dispatched_count: 0, error_count: 2 }), { status: 502 })
      });
      const o3 = parseKvLines(await readTempFileText(f3));
      assert.deepEqual([r502.ok, o3.http_status, o3.error_count, o3.outcome_ok, 'evil' in o3, o3.tail_stage.includes(secret)], [false, '502', '2', 'false', false, false]);

      const f4 = path.join(dir, 'o4.txt');
      const rTo = await runNotifyFanoutForTest({
        env: { ...baseEnv, 'INPUT_TIMEOUT-SECONDS': '1', GITHUB_OUTPUT: f4 }, logger: silent, retryBackoffMs: 0,
        fetchImpl: makeAbortAwareNeverFetch()
      });
      assert.deepEqual([rTo.ok, parseKvLines(await readTempFileText(f4))], [false, {
        http_status: '0', tail_stage: '', cutoff_reached: 'false', dispatched_count: '0', error_count: '1', outcome_ok: 'false'
      }]);

      const srv = http.createServer((_req, res) => {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: false, stage: 'newborn_rehunt', cutoff_reached: false, dispatched_count: 0, error_count: 1 }));
      });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const f5 = path.join(dir, 'o5.txt');
      try {
        const status = await new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [path.resolve(process.cwd(), '.github/actions/notify-fanout/main.mjs')], {
            env: { ...process.env, ...baseEnv, 'INPUT_APP-PUBLIC-URL': `http://127.0.0.1:${srv.address().port}`, GITHUB_OUTPUT: f5 },
            stdio: 'ignore'
          });
          child.on('error', reject);
          child.on('close', resolve);
        });
        assert.equal(status, 1);
        assert.deepEqual(parseKvLines(await readTempFileText(f5)), {
          http_status: '502', tail_stage: 'newborn_rehunt', cutoff_reached: 'false', dispatched_count: '0', error_count: '1', outcome_ok: 'false'
        });
      } finally {
        await new Promise((r) => srv.close(r));
      }
    });
  });
});

describe('178.3 Stage 0 overnight-preflight.mjs Atomic Same-UTC-Day Guard & Heartbeat Bootstrap', () => {
  it('claims wake_shield_cron, skips duplicate github_schedule backup, permits manual runs, and arms preflight heartbeat', async () => {
    const db = createOvernightStateSql();
    const [tPrimary, tBackup, tManual] = [Date.parse('2026-12-23T01:17:04.000Z'), Date.parse('2026-12-23T03:17:00.000Z'), Date.parse('2026-12-23T05:00:00.000Z')];

    await withTempSyntheticRepo('pae-178-pre-', { 'out1.txt': '', 'sum1.md': '', 'out2.txt': '', 'sum2.md': '', 'out3.txt': '' }, async (dir) => {
      const [o1, s1, o2, s2, o3] = ['out1.txt', 'sum1.md', 'out2.txt', 'sum2.md', 'out3.txt'].map((f) => path.join(dir, f));
      const res1 = await runOvernightPreflight({
        sql: db.sql, nowMs: tPrimary,
        env: {
          GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_TRIGGER_ORIGIN: 'wake_shield_cron',
          INPUT_SCHEDULED_FOR_UTC: '2026-12-23T01:17:00.000Z', WORKSPACE_ID: 'all',
          GITHUB_RUN_ID: 'run_primary_1', GITHUB_OUTPUT: o1, GITHUB_STEP_SUMMARY: s1
        }
      });
      assert.deepEqual([res1.should_run, res1.skip_reason, res1.trigger_origin, res1.utc_date], [true, '', 'wake_shield_cron', '2026-12-23']);
      assert.deepEqual(parseKvLines(await readTempFileText(o1)), {
        should_run: 'true', skip_reason: '', utc_date: '2026-12-23',
        run_started_at: '2026-12-23T01:17:04.000Z', trigger_origin: 'wake_shield_cron', scheduled_for_utc: '2026-12-23T01:17:00.000Z',
        run_stage2_creator_sync: 'true', run_stage3_taxonomy: 'true',
        run_stage4_creator_metrics: 'true', run_stage5_domain_intel: 'true'
      });
      const hb1 = await readOvernightStageHeartbeat(db.sql, { nowMs: tPrimary + 1000 });
      assert.deepEqual([hb1?.active, hb1?.stage, hb1?.github_run_id], [true, 'preflight', 'run_primary_1']);

      const res2 = await runOvernightPreflight({
        sql: db.sql, nowMs: tBackup,
        env: { GITHUB_EVENT_NAME: 'schedule', WORKSPACE_ID: 'all', GITHUB_RUN_ID: 'run_backup_2', GITHUB_OUTPUT: o2, GITHUB_STEP_SUMMARY: s2 }
      });
      assert.deepEqual([res2.should_run, res2.skip_reason, res2.trigger_origin, res2.scheduled_for_utc], [false, 'already_ran_today', 'github_schedule', '2026-12-23T03:17:00.000Z']);
      assert.equal(parseKvLines(await readTempFileText(o2)).should_run, 'false');
      assert.match(await readTempFileText(s2), /already_ran_today/);
      assert.equal((await readOvernightStageHeartbeat(db.sql, { nowMs: tPrimary + 1000 }))?.github_run_id, 'run_primary_1');

      const res3 = await runOvernightPreflight({
        sql: db.sql, nowMs: tManual,
        env: { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_TRIGGER_ORIGIN: 'manual', WORKSPACE_ID: '7', GITHUB_RUN_ID: 'run_manual_3', GITHUB_OUTPUT: o3 }
      });
      assert.deepEqual([res3.should_run, res3.skip_reason, res3.trigger_origin, res3.scheduled_for_utc, res3.workspace_scope], [true, '', 'manual', '', '7']);

      const nextCtx = resolvePreflightTriggerContext({ GITHUB_EVENT_NAME: 'schedule', WORKSPACE_ID: 'all' }, { nowMs: Date.parse('2026-12-24T03:17:00.000Z') });
      assert.deepEqual([nextCtx.triggerOrigin, nextCtx.utcDate, nextCtx.scheduledForUtc], ['github_schedule', '2026-12-24', '2026-12-24T03:17:00.000Z']);
    });
  });
});

describe('178.4 Stage 8 overnight-digest.mjs Telemetry, Anomalies, Cleanup & SSRF-Hardened Webhook', () => {
  it('persists clean digest with 0 webhook calls, detects all anomaly classes, guarantees finally cleanup, and blocks SSRF/redirects', async () => {
    const cleanNow = Date.parse('2026-12-23T04:00:00.000Z');
    const cleanDb = createOvernightStateSql({
      manifests: [{ transient_deferred_count: 0, soft_wall_clock_hit: false }],
      cookieStats: { total_cookies: 3, enabled_cookies: 3, healthy_count: 3, cooldown_count: 0, expired_count: 0, total_daily_requests: 600, max_cookie_daily_requests: 250 },
      dbSizeBytes: 210 * 1024 * 1024,
      topTables: [{ table_name: 'universal_master_pins', total_bytes: 120 * 1024 * 1024, table_bytes: 80 * 1024 * 1024, index_bytes: 40 * 1024 * 1024 }]
    });
    await writeOvernightDigestRow(cleanDb.sql, {
      utcDate: '2026-12-22', githubRunId: 'run_prev', nowMs: cleanNow - 86_400_000,
      payload: { database: { db_size_bytes: 200 * 1024 * 1024, top_tables: [{ table_name: 'universal_master_pins', total_bytes: 115 * 1024 * 1024 }] } }
    });
    await runOvernightPreflight({
      sql: cleanDb.sql, nowMs: Date.parse('2026-12-23T01:17:10.000Z'),
      env: { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_TRIGGER_ORIGIN: 'wake_shield_cron', INPUT_SCHEDULED_FOR_UTC: '2026-12-23T01:17:00.000Z', GITHUB_RUN_ID: 'run_clean_1' }
    });

    let webhookHits = 0;
    await withTempSyntheticRepo('pae-178-dig-', { 'sum.md': '', 'out.txt': '' }, async (dir) => {
      const [sumPath, outPath] = [path.join(dir, 'sum.md'), path.join(dir, 'out.txt')];
      const cleanRes = await runOvernightDigest({
        sql: cleanDb.sql, nowMs: cleanNow, logger: { log() {}, error() {} },
        fetchImpl: async () => { webhookHits += 1; return new Response('ok', { status: 200 }); },
        env: {
          GITHUB_RUN_ID: 'run_clean_1', GITHUB_REPOSITORY: 'owner/pae', PREFLIGHT_UTC_DATE: '2026-12-23',
          PREFLIGHT_TRIGGER_ORIGIN: 'wake_shield_cron', PREFLIGHT_SCHEDULED_FOR_UTC: '2026-12-23T01:17:00.000Z', PREFLIGHT_RUN_STARTED_AT: '2026-12-23T01:17:10.000Z',
          STAGE0_RESULT: 'success', STAGE1_RESULT: 'success', STAGE1P2_RESULT: 'skipped', STAGE2_RESULT: 'success', STAGE3_RESULT: 'success',
          STAGE3P2_RESULT: 'skipped', STAGE4_RESULT: 'success', STAGE5_RESULT: 'success', STAGE6_RESULT: 'success', STAGE7_RESULT: 'success',
          STAGE7_HTTP_STATUS: '200', STAGE7_TAIL_STAGE: 'idle', STAGE7_CUTOFF_REACHED: 'false', STAGE7_DISPATCHED_COUNT: '0', STAGE7_ERROR_COUNT: '0', STAGE7_OUTCOME_OK: 'true',
          OVERNIGHT_ALERT_WEBHOOK_URL: 'https://hooks.slack.com/services/T00/B00/cleanToken999', GITHUB_STEP_SUMMARY: sumPath, GITHUB_OUTPUT: outPath
        }
      });
      assert.deepEqual([cleanRes.severity, cleanRes.anomalies.length, cleanRes.persisted, webhookHits], ['ok', 0, true, 0]);
      assert.deepEqual([cleanRes.database.db_size_delta_bytes, cleanRes.database.db_size_delta_pct, cleanRes.database.top_tables[0].delta_bytes], [10 * 1024 * 1024, 5, 5 * 1024 * 1024]);
      assert.equal(await readOvernightStageHeartbeat(cleanDb.sql, { nowMs: cleanNow }), null);
      assert.equal(cleanDb.store.get(`${OVERNIGHT_STATE_CACHE_KIND}|US|run_guard:2026-12-23`)?.payload?.status, 'completed');
      assert.equal(JSON.stringify(cleanRes).includes('daily_cap'), false, 'Digest must NEVER emit daily_cap');
      assert.match(await readTempFileText(sumPath), /ALL SYSTEMS HEALTHY/);
      assert.deepEqual(parseKvLines(await readTempFileText(outPath)), { anomaly_count: '0', severity: 'ok', fail_closed: 'false', webhook_sent: 'false' });
    });

    const anomDb = createOvernightStateSql({
      manifests: [{ transient_deferred_count: 14, soft_wall_clock_hit: true }], resumeCounter: { remaining_due: 9 },
      cookieStats: { total_cookies: 3, enabled_cookies: 3, healthy_count: 0, cooldown_count: 2, expired_count: 1, total_daily_requests: 6200, max_cookie_daily_requests: 4500 },
      dbSizeBytes: 300 * 1024 * 1024,
      topTables: [{ table_name: 'pins_daily_metrics', total_bytes: 180 * 1024 * 1024, table_bytes: 140 * 1024 * 1024, index_bytes: 40 * 1024 * 1024 }]
    });
    await writeOvernightDigestRow(anomDb.sql, { utcDate: '2026-12-22', githubRunId: 'run_prev', nowMs: cleanNow - 86_400_000, payload: { database: { db_size_bytes: 200 * 1024 * 1024, top_tables: [] } } });
    const postedHooks = [];
    let hookAttempt = 0;
    const anomRes = await runOvernightDigest({
      sql: anomDb.sql, nowMs: cleanNow, retryDelayMs: 0, sleepImpl: async () => {}, logger: { log() {}, error() {} },
      fetchImpl: async (url, init) => {
        hookAttempt += 1;
        postedHooks.push({ url, redirect: init.redirect, body: JSON.parse(init.body) });
        return hookAttempt === 1 ? new Response('retry me', { status: 503 }) : new Response('ok', { status: 200 });
      },
      env: {
        GITHUB_RUN_ID: 'run_anom_2', GITHUB_REPOSITORY: 'owner/pae', PREFLIGHT_UTC_DATE: '2026-12-23',
        PREFLIGHT_TRIGGER_ORIGIN: 'github_schedule', PREFLIGHT_SCHEDULED_FOR_UTC: '2026-12-23T01:17:00.000Z', PREFLIGHT_RUN_STARTED_AT: '2026-12-23T03:17:00.000Z',
        STAGE0_RESULT: 'success', STAGE1_RESULT: 'success', STAGE1P2_RESULT: 'skipped', STAGE2_RESULT: 'failure', STAGE3_RESULT: 'success',
        STAGE3P2_RESULT: 'skipped', STAGE4_RESULT: 'success', STAGE5_RESULT: 'success', STAGE6_RESULT: 'success', STAGE7_RESULT: 'failure',
        STAGE7_HTTP_STATUS: '502', STAGE7_TAIL_STAGE: 'cutoff_reached', STAGE7_CUTOFF_REACHED: 'true', STAGE7_DISPATCHED_COUNT: '0', STAGE7_ERROR_COUNT: '2', STAGE7_OUTCOME_OK: 'false',
        OVERNIGHT_ALERT_WEBHOOK_URL: 'https://hooks.slack.com/services/T00/B00/secretHookTok88'
      }
    });
    const codes = new Set(anomRes.anomalies.map((a) => a.code));
    for (const reqCode of ['stage_failure', 'wake_shield_missed_rescue', 'cron_drift_high', 'pidgets_deferred', 'stage7_error', 'stage7_cutoff_reached', 'zero_healthy_cookies', 'cookie_daily_requests_high', 'pg_db_size_spike']) {
      assert.ok(codes.has(reqCode), `Missing anomaly code: ${reqCode}`);
    }
    assert.deepEqual([anomRes.severity, anomRes.webhook.sent, anomRes.webhook.attempts, postedHooks.length, postedHooks[0].redirect], ['critical', true, 2, 2, 'error']);
    assert.deepEqual([postedHooks[0].body.event, postedHooks[0].body.utc_date, postedHooks[0].body.severity], ['pae_overnight_anomaly', '2026-12-23', 'critical']);
    assert.ok(postedHooks[0].body.text && postedHooks[0].body.content);

    // Cancelled upstream stage (Stage 7 skipped) & cancelled Stage 7 itself: heartbeat cleared, stage_cancelled warning, ZERO false-positive stage7_error
    for (const [runId, s3Res, s7Res] of [
      ['run_cancel_up', 'cancelled', 'skipped'],
      ['run_cancel_s7', 'success', 'cancelled']
    ]) {
      const cDb = createOvernightStateSql();
      await runOvernightPreflight({ sql: cDb.sql, nowMs: Date.parse('2026-12-23T01:17:00.000Z'), env: { GITHUB_EVENT_NAME: 'schedule', GITHUB_RUN_ID: runId } });
      const cRes = await runOvernightDigest({
        sql: cDb.sql, nowMs: Date.parse('2026-12-23T02:00:00.000Z'), logger: { log() {}, error() {} },
        env: {
          GITHUB_RUN_ID: runId, PREFLIGHT_UTC_DATE: '2026-12-23', STAGE0_RESULT: 'success', STAGE1_RESULT: 'success',
          STAGE1P2_RESULT: 'skipped', STAGE2_RESULT: 'success', STAGE3_RESULT: s3Res, STAGE3P2_RESULT: 'skipped',
          STAGE4_RESULT: s3Res === 'cancelled' ? 'skipped' : 'success', STAGE5_RESULT: s3Res === 'cancelled' ? 'skipped' : 'success',
          STAGE6_RESULT: s3Res === 'cancelled' ? 'skipped' : 'success', STAGE7_RESULT: s7Res
        }
      });
      const cCodes = cRes.anomalies.map((a) => a.code);
      assert.deepEqual([cRes.severity, cCodes.includes('stage_cancelled'), cCodes.includes('stage7_error')], ['warning', true, false], `Cancelled case ${runId} must emit warning stage_cancelled and 0 stage7_error`);
      assert.equal(await readOvernightStageHeartbeat(cDb.sql, { nowMs: Date.parse('2026-12-23T02:00:00.000Z') }), null);
      assert.equal(cDb.store.get(`${OVERNIGHT_STATE_CACHE_KIND}|US|run_guard:2026-12-23`)?.payload?.status, 'cancelled');
    }

    // Guaranteed finally cleanup on write failure + fatal PG SQLSTATE 42P01 propagation
    const failDb = createOvernightStateSql({ failDigestWrite: true });
    await runOvernightPreflight({ sql: failDb.sql, nowMs: Date.parse('2026-12-23T01:17:00.000Z'), env: { GITHUB_EVENT_NAME: 'schedule', GITHUB_RUN_ID: 'run_fail_3' } });
    await assert.rejects(
      () => runOvernightDigest({ sql: failDb.sql, nowMs: Date.parse('2026-12-23T01:20:00.000Z'), logger: { log() {}, error() {} }, env: { GITHUB_RUN_ID: 'run_fail_3', PREFLIGHT_UTC_DATE: '2026-12-23', STAGE3_RESULT: 'cancelled' } }),
      /Failed to persist Stage 8 overnight digest/
    );
    assert.equal(await readOvernightStageHeartbeat(failDb.sql, { nowMs: Date.parse('2026-12-23T01:20:00.000Z') }), null);

    const fatalErr = Object.assign(new Error('relation "workspace_cookie_pool" does not exist'), { code: '42P01' });
    const fatalDb = createOvernightStateSql({ throwOnQuery: (q) => { if (/FROM public\.workspace_cookie_pool/i.test(q)) throw fatalErr; } });
    await assert.rejects(() => runOvernightDigest({ sql: fatalDb.sql, nowMs: cleanNow, logger: { log() {}, error() {} }, env: { PREFLIGHT_UTC_DATE: '2026-12-23' } }), (e) => e === fatalErr);

    // SSRF, non-https, embedded creds, redirect-block, fail-fast thrown SsrfBlockedError/redirect & secret URL redaction
    for (const badUrl of [
      'http://hooks.slack.com/services/a/b/c', 'https://127.0.0.1/hook', 'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.1/internal', 'https://localhost/hook', 'https://[::1]/hook',
      'https://user:pass@hooks.slack.com/services/a/b/c', 'https://hooks.slack.com/services/a\nb'
    ]) {
      assert.equal(validateAlertWebhookUrl(badUrl).ok, false, `Must reject unsafe webhook URL: ${badUrl}`);
    }
    const errLogs = [];
    let redirCalls = 0;
    const redirRes = await dispatchOvernightAnomalyWebhook(
      { utc_date: '2026-12-23', severity: 'warning', anomalies: [{ code: 'cron_drift_high', severity: 'warning', message: 'drift' }] },
      {
        webhookUrl: 'https://hooks.slack.com/services/T00/B00/VERY_SECRET_HOOK_TOKEN', retryDelayMs: 0, logger: { log() {}, error: (m) => errLogs.push(String(m)) },
        fetchImpl: async () => { redirCalls += 1; return new Response('', { status: 302, headers: { location: 'https://evil.example' } }); }
      }
    );
    assert.deepEqual([redirRes.sent, redirRes.attempts, redirCalls], [false, 1, 1]);
    assert.equal(errLogs.join('\n').includes('VERY_SECRET_HOOK_TOKEN'), false);

    for (const [label, thrown] of [
      ['SsrfBlockedError', new SsrfBlockedError('Blocked DNS rebinding', { host: 'hooks.slack.com', reason: 'RESOLVED_TO_BLOCKED_IP' })],
      ['redirect TypeError', new TypeError('fetch failed', { cause: new Error('unexpected redirect') })]
    ]) {
      let calls = 0;
      const res = await dispatchOvernightAnomalyWebhook(
        { utc_date: '2026-12-23', severity: 'warning', anomalies: [{ code: 'cron_drift_high', severity: 'warning', message: 'drift' }] },
        {
          webhookUrl: 'https://hooks.slack.com/services/T00/B00/FAILFAST_TOK', retryDelayMs: 0, logger: { log() {}, error() {} },
          fetchImpl: async () => { calls += 1; throw thrown; }
        }
      );
      assert.deepEqual([res.sent, res.attempts, calls], [false, 1, 1], `${label} must fail fast with 0 retries`);
    }
  });
});
