/**
 * tests/180-pr38-redteam-digest-and-webhook-redaction.test.mjs
 *
 * PR #38 Red-Team Remediation Behavioral & Static Hygiene Suite (`<= 490 NL`, LF-only, 0 `node:fs`, 0 public IPv4):
 *  - P1-2: Cancelled-preflight Stage 8 trigger + `'preflight_failed'` / `'cancelled'` run-guard reclaim at 03:17 UTC
 *          vs non-reclaimable `'completed_with_errors'` when Stages 1..5 succeeded + workflow hygiene lock.
 *  - P1-3: Zero false-positive `stage7_error` when Stages 1..7 are skipped, while preserving `failure` / `error_count > 0`.
 *  - P1-4: Normalized URL, bare path, path-segment, query-value, and Slack/Discord webhook secret redaction across
 *          `::warning::` logs, persisted `digest:<utcDate>` JSONB, and `$GITHUB_STEP_SUMMARY`.
 *  - P2-2: Recursive `workers/wake-shield` hardcoded production machine-ID ban (`wrangler.prod.toml`, nested `.json`/`.mjs`).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import {
  OVERNIGHT_STATE_CACHE_KIND,
  readOvernightStageHeartbeat
} from '../src/modules/overnight/overnight-state-store.mjs';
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

function unwrapParam(val) {
  const raw = (val && typeof val === 'object' && 'value' in val) ? val.value : val;
  return typeof raw === 'string' ? JSON.parse(raw) : structuredClone(raw);
}

function createReclaimAwareOvernightSql({ throwOnQuery = null } = {}) {
  const store = new Map();
  const keyOf = (kind, country, fk) => `${kind}|${country}|${fk}`;
  const sql = createMockSql((q, vals) => {
    if (typeof throwOnQuery === 'function') throwOnQuery(q, vals);
    // Conditional atomic claim/reclaim: INSERT ... ON CONFLICT ... DO UPDATE ... WHERE ... RETURNING payload
    if (/INSERT INTO public\.trends_cache/i.test(q) && /ON CONFLICT[\s\S]*DO UPDATE[\s\S]*WHERE/i.test(q)) {
      const [kind, country, fk, rawPay, expIso, updIso] = vals;
      const k = keyOf(kind, country, fk);
      const nextRow = { cache_kind: kind, country, filter_key: fk, payload: unwrapParam(rawPay), expires_at: expIso, updated_at: updIso };
      const existing = store.get(k);
      if (!existing) {
        store.set(k, nextRow);
        return [{ payload: structuredClone(nextRow.payload) }];
      }
      const nowIso = vals[6] || updIso;
      const isExpired = Date.parse(existing.expires_at) <= Date.parse(nowIso);
      const status = String(existing.payload?.status || '');
      if (isExpired || status === 'cancelled' || status === 'preflight_failed') {
        store.set(k, nextRow);
        return [{ payload: structuredClone(nextRow.payload) }];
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
    if (/FROM public\.trends_cache/i.test(q) && /filter_key LIKE 'digest:%'/i.test(q)) return [];
    if (/FROM public\.trends_cache/i.test(q) && /daily_pulse_manifest/i.test(q)) return [];
    if (/FROM public\.trends_cache/i.test(q)) {
      const row = store.get(keyOf(vals[0], vals[1], vals[2]));
      if (!row) return [];
      if (/expires_at >/i.test(q) && Date.parse(row.expires_at) <= Date.parse(vals[3])) return [];
      return [structuredClone(row)];
    }
    if (/FROM public\.workspace_cookie_pool/i.test(q)) {
      return [{ total_cookies: 2, enabled_cookies: 2, healthy_count: 2, cooldown_count: 0, expired_count: 0, total_daily_requests: 50, max_cookie_daily_requests: 30 }];
    }
    if (/pg_database_size\(current_database\(\)\)/i.test(q)) return [{ db_size_bytes: 100 * 1024 * 1024 }];
    if (/pg_total_relation_size\(c\.oid\)/i.test(q)) return [];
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

describe('180.1 [P1-2] Cancelled/Preflight-Failed 03:17 UTC Reclaim vs Partial-Run Guard + Workflow Hygiene Lock', () => {
  it('reclaims 01:17 runs that cancelled or failed before any downstream success, blocks reclaim after partial success, and locks cancelled-preflight if:', async () => {
    const t0117 = Date.parse('2026-12-23T01:17:05.000Z');
    const t0125 = Date.parse('2026-12-23T01:25:00.000Z');
    const t0317 = Date.parse('2026-12-23T03:17:00.000Z');
    const silent = { log() {}, error() {} };

    // (a) Cancelled at Stage 1 -> Stage 8 marks 'cancelled' + clears heartbeat -> 03:17 github_schedule reclaims
    const cancelDb = createReclaimAwareOvernightSql();
    const cPre1 = await runOvernightPreflight({
      sql: cancelDb.sql, nowMs: t0117,
      env: { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_TRIGGER_ORIGIN: 'wake_shield_cron', INPUT_SCHEDULED_FOR_UTC: '2026-12-23T01:17:00.000Z', GITHUB_RUN_ID: 'run_c1' }
    });
    assert.equal(cPre1.should_run, true);
    await runOvernightDigest({
      sql: cancelDb.sql, nowMs: t0125, logger: silent,
      env: {
        GITHUB_RUN_ID: 'run_c1', PREFLIGHT_UTC_DATE: '2026-12-23',
        STAGE0_RESULT: 'success', STAGE1_RESULT: 'cancelled', STAGE1P2_RESULT: 'skipped', STAGE2_RESULT: 'skipped',
        STAGE3_RESULT: 'skipped', STAGE3P2_RESULT: 'skipped', STAGE4_RESULT: 'skipped', STAGE5_RESULT: 'skipped',
        STAGE6_RESULT: 'skipped', STAGE7_RESULT: 'skipped'
      }
    });
    assert.equal(cancelDb.store.get(`${OVERNIGHT_STATE_CACHE_KIND}|US|run_guard:2026-12-23`)?.payload?.status, 'cancelled');
    assert.equal(await readOvernightStageHeartbeat(cancelDb.sql, { nowMs: t0125 }), null);
    const cBackup = await runOvernightPreflight({
      sql: cancelDb.sql, nowMs: t0317,
      env: { GITHUB_EVENT_NAME: 'schedule', GITHUB_RUN_ID: 'run_c2_backup' }
    });
    assert.deepEqual([cBackup.should_run, cBackup.skip_reason, cBackup.trigger_origin], [true, '', 'github_schedule']);

    // (b) Failed in preflight-guard -> Stage 8 marks 'preflight_failed' + clears heartbeat -> 03:17 github_schedule reclaims
    const preFailDb = createReclaimAwareOvernightSql();
    await runOvernightPreflight({
      sql: preFailDb.sql, nowMs: t0117,
      env: { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_TRIGGER_ORIGIN: 'wake_shield_cron', GITHUB_RUN_ID: 'run_pf1' }
    });
    await runOvernightDigest({
      sql: preFailDb.sql, nowMs: t0125, logger: silent,
      env: {
        GITHUB_RUN_ID: 'run_pf1', PREFLIGHT_UTC_DATE: '2026-12-23',
        STAGE0_RESULT: 'failure', STAGE1_RESULT: 'skipped', STAGE1P2_RESULT: 'skipped', STAGE2_RESULT: 'skipped',
        STAGE3_RESULT: 'skipped', STAGE3P2_RESULT: 'skipped', STAGE4_RESULT: 'skipped', STAGE5_RESULT: 'skipped',
        STAGE6_RESULT: 'skipped', STAGE7_RESULT: 'skipped'
      }
    });
    assert.equal(preFailDb.store.get(`${OVERNIGHT_STATE_CACHE_KIND}|US|run_guard:2026-12-23`)?.payload?.status, 'preflight_failed');
    assert.equal(await readOvernightStageHeartbeat(preFailDb.sql, { nowMs: t0125 }), null);
    const pfBackup = await runOvernightPreflight({
      sql: preFailDb.sql, nowMs: t0317,
      env: { GITHUB_EVENT_NAME: 'schedule', GITHUB_RUN_ID: 'run_pf2_backup' }
    });
    assert.deepEqual([pfBackup.should_run, pfBackup.skip_reason], [true, '']);
    assert.ok(
      preFailDb.sql.calls.some((c) => /ON CONFLICT[\s\S]*DO UPDATE[\s\S]*WHERE[\s\S]*'cancelled',\s*'preflight_failed'/i.test(c.sql)),
      'claimOvernightDailyRunGuard must execute atomic conditional reclaim SQL'
    );

    // (b2) 0 downstream successes (Stage 1 failed, Stages 2..7 skipped) -> 'preflight_failed' -> 03:17 backup reclaims
    const zeroSuccDb = createReclaimAwareOvernightSql();
    await runOvernightPreflight({ sql: zeroSuccDb.sql, nowMs: t0117, env: { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_TRIGGER_ORIGIN: 'wake_shield_cron', GITHUB_RUN_ID: 'run_zs1' } });
    await runOvernightDigest({
      sql: zeroSuccDb.sql, nowMs: t0125, logger: silent,
      env: {
        GITHUB_RUN_ID: 'run_zs1', PREFLIGHT_UTC_DATE: '2026-12-23',
        STAGE0_RESULT: 'success', STAGE1_RESULT: 'failure', STAGE1P2_RESULT: 'skipped', STAGE2_RESULT: 'skipped',
        STAGE3_RESULT: 'skipped', STAGE3P2_RESULT: 'skipped', STAGE4_RESULT: 'skipped', STAGE5_RESULT: 'skipped',
        STAGE6_RESULT: 'skipped', STAGE7_RESULT: 'skipped'
      }
    });
    assert.equal(zeroSuccDb.store.get(`${OVERNIGHT_STATE_CACHE_KIND}|US|run_guard:2026-12-23`)?.payload?.status, 'preflight_failed');
    const zsBackup = await runOvernightPreflight({ sql: zeroSuccDb.sql, nowMs: t0317, env: { GITHUB_EVENT_NAME: 'schedule', GITHUB_RUN_ID: 'run_zs2_backup' } });
    assert.deepEqual([zsBackup.should_run, zsBackup.skip_reason], [true, '']);

    // (c) Partial run where Stages 1..6 succeeded and Stage 7 failed -> 'completed_with_errors' -> 03:17 backup skips (no double-run!)
    const partialDb = createReclaimAwareOvernightSql();
    await runOvernightPreflight({
      sql: partialDb.sql, nowMs: t0117,
      env: { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_TRIGGER_ORIGIN: 'wake_shield_cron', GITHUB_RUN_ID: 'run_part1' }
    });
    await runOvernightDigest({
      sql: partialDb.sql, nowMs: t0125, logger: silent,
      env: {
        GITHUB_RUN_ID: 'run_part1', PREFLIGHT_UTC_DATE: '2026-12-23',
        STAGE0_RESULT: 'success', STAGE1_RESULT: 'success', STAGE1P2_RESULT: 'skipped', STAGE2_RESULT: 'success',
        STAGE3_RESULT: 'success', STAGE3P2_RESULT: 'skipped', STAGE4_RESULT: 'success', STAGE5_RESULT: 'success',
        STAGE6_RESULT: 'success', STAGE7_RESULT: 'failure', STAGE7_HTTP_STATUS: '502', STAGE7_ERROR_COUNT: '1', STAGE7_OUTCOME_OK: 'false'
      }
    });
    assert.equal(partialDb.store.get(`${OVERNIGHT_STATE_CACHE_KIND}|US|run_guard:2026-12-23`)?.payload?.status, 'completed_with_errors');
    const partBackup = await runOvernightPreflight({
      sql: partialDb.sql, nowMs: t0317,
      env: { GITHUB_EVENT_NAME: 'schedule', GITHUB_RUN_ID: 'run_part2_backup' }
    });
    assert.deepEqual([partBackup.should_run, partBackup.skip_reason], [false, 'already_ran_today']);

    // (c2) Fatal telemetry PG error (digest === null in finally): must fall back to env STAGE0..STAGE7 so
    //      completed stages mark 'completed_with_errors' (no 03:17 double-run) and cancelled preflight marks 'cancelled' (reclaimable)
    const fatalColErr = Object.assign(new Error('column "x" does not exist'), { code: '42703' });
    const fatalOkDb = createReclaimAwareOvernightSql({ throwOnQuery: (q) => { if (/FROM public\.workspace_cookie_pool/i.test(q)) throw fatalColErr; } });
    await runOvernightPreflight({ sql: fatalOkDb.sql, nowMs: t0117, env: { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_TRIGGER_ORIGIN: 'wake_shield_cron', GITHUB_RUN_ID: 'run_fok1' } });
    await assert.rejects(
      () => runOvernightDigest({
        sql: fatalOkDb.sql, nowMs: t0125, logger: silent,
        env: {
          GITHUB_RUN_ID: 'run_fok1', PREFLIGHT_UTC_DATE: '2026-12-23',
          STAGE0_RESULT: 'success', STAGE1_RESULT: 'success', STAGE1P2_RESULT: 'skipped', STAGE2_RESULT: 'success',
          STAGE3_RESULT: 'success', STAGE3P2_RESULT: 'skipped', STAGE4_RESULT: 'success', STAGE5_RESULT: 'success',
          STAGE6_RESULT: 'success', STAGE7_RESULT: 'success'
        }
      }),
      (e) => e === fatalColErr
    );
    assert.equal(fatalOkDb.store.get(`${OVERNIGHT_STATE_CACHE_KIND}|US|run_guard:2026-12-23`)?.payload?.status, 'completed_with_errors');
    assert.equal(await readOvernightStageHeartbeat(fatalOkDb.sql, { nowMs: t0125 }), null);
    const fatalOkBackup = await runOvernightPreflight({ sql: fatalOkDb.sql, nowMs: t0317, env: { GITHUB_EVENT_NAME: 'schedule', GITHUB_RUN_ID: 'run_fok2_backup' } });
    assert.deepEqual([fatalOkBackup.should_run, fatalOkBackup.skip_reason], [false, 'already_ran_today']);

    const fatalCancelDb = createReclaimAwareOvernightSql({ throwOnQuery: (q) => { if (/FROM public\.workspace_cookie_pool/i.test(q)) throw fatalColErr; } });
    await runOvernightPreflight({ sql: fatalCancelDb.sql, nowMs: t0117, env: { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_TRIGGER_ORIGIN: 'wake_shield_cron', GITHUB_RUN_ID: 'run_fc1' } });
    await assert.rejects(
      () => runOvernightDigest({
        sql: fatalCancelDb.sql, nowMs: t0125, logger: silent,
        env: { GITHUB_RUN_ID: 'run_fc1', PREFLIGHT_UTC_DATE: '2026-12-23', STAGE0_RESULT: 'cancelled', STAGE1_RESULT: 'skipped', STAGE7_RESULT: 'skipped' }
      }),
      (e) => e === fatalColErr
    );
    assert.equal(fatalCancelDb.store.get(`${OVERNIGHT_STATE_CACHE_KIND}|US|run_guard:2026-12-23`)?.payload?.status, 'cancelled');
    const fatalCancelBackup = await runOvernightPreflight({ sql: fatalCancelDb.sql, nowMs: t0317, env: { GITHUB_EVENT_NAME: 'schedule', GITHUB_RUN_ID: 'run_fc2_backup' } });
    assert.deepEqual([fatalCancelBackup.should_run, fatalCancelBackup.skip_reason], [true, '']);

    // (d) Workflow hygiene lock enforces needs.preflight-guard.result == 'cancelled' on Stage 8 overnight-digest
    const base = await buildLiveBaselineRepoMap();
    const ov = base['.github/workflows/overnight-orchestrator.yml'];
    await withTempSyntheticRepo('pae-180-p12-', {
      ...base,
      '.github/workflows/overnight-orchestrator.yml': ov.replace(" || needs.preflight-guard.result == 'cancelled'", '')
    }, (root) => {
      assert.throws(() => verifyWorkflowVaultAndDualModeHygiene(root), /needs\.preflight-guard\.result == 'cancelled'/);
    });
  });
});

describe('180.2 [P1-3] Zero False-Positive stage7_error on Skipped Runs', () => {
  it('emits 0 stage7_error when Stages 1..7 are skipped while still flagging Stage 7 failure or explicit error_count > 0', async () => {
    const nowMs = Date.parse('2026-12-23T04:00:00.000Z');
    const silent = { log() {}, error() {} };
    let webhookHits = 0;

    const skipRes = await runOvernightDigest({
      sql: createReclaimAwareOvernightSql().sql, nowMs, logger: silent,
      fetchImpl: async () => { webhookHits += 1; return new Response('ok', { status: 200 }); },
      env: {
        GITHUB_RUN_ID: 'run_skip_1', PREFLIGHT_UTC_DATE: '2026-12-23',
        STAGE0_RESULT: 'success', STAGE1_RESULT: 'skipped', STAGE1P2_RESULT: 'skipped', STAGE2_RESULT: 'skipped',
        STAGE3_RESULT: 'skipped', STAGE3P2_RESULT: 'skipped', STAGE4_RESULT: 'skipped', STAGE5_RESULT: 'skipped',
        STAGE6_RESULT: 'skipped', STAGE7_RESULT: 'skipped',
        OVERNIGHT_ALERT_WEBHOOK_URL: 'https://hooks.slack.com/services/T00/B00/NoAlertOnSkipToken'
      }
    });
    assert.deepEqual([skipRes.severity, skipRes.anomalies.some((a) => a.code === 'stage7_error'), skipRes.anomalies.length, webhookHits], ['ok', false, 0, 0]);

    const failRes = await runOvernightDigest({
      sql: createReclaimAwareOvernightSql().sql, nowMs, logger: silent,
      env: { GITHUB_RUN_ID: 'run_fail_s7', PREFLIGHT_UTC_DATE: '2026-12-23', STAGE0_RESULT: 'success', STAGE7_RESULT: 'failure', STAGE7_HTTP_STATUS: '502' }
    });
    assert.deepEqual([failRes.severity, failRes.anomalies.some((a) => a.code === 'stage7_error')], ['critical', true]);

    const errCntRes = await runOvernightDigest({
      sql: createReclaimAwareOvernightSql().sql, nowMs, logger: silent,
      env: { GITHUB_RUN_ID: 'run_errcnt_s7', PREFLIGHT_UTC_DATE: '2026-12-23', STAGE0_RESULT: 'success', STAGE7_RESULT: 'success', STAGE7_ERROR_COUNT: '2' }
    });
    assert.deepEqual([errCntRes.severity, errCntRes.anomalies.some((a) => a.code === 'stage7_error')], ['critical', true]);
  });
});

describe('180.3 [P1-4] Normalized & Path-Echoed Webhook Secret Redaction (Slack & Discord)', () => {
  it('strips normalized URLs, bare paths, path segments, and query secrets from error logs, digest JSONB, and Step Summary', async () => {
    const nowMs = Date.parse('2026-12-23T04:00:00.000Z');
    const cases = [
      {
        name: 'Slack uppercase + :443 + bare path echo',
        rawUrl: 'https://HOOKS.SLACK.COM:443/services/T00/B00/SUPER_SECRET_SLACK_TOKEN_987654',
        echoBody: 'bad request for https://hooks.slack.com/services/T00/B00/SUPER_SECRET_SLACK_TOKEN_987654 path=/services/T00/B00/SUPER_SECRET_SLACK_TOKEN_987654 tok=SUPER_SECRET_SLACK_TOKEN_987654',
        forbidden: ['SUPER_SECRET_SLACK_TOKEN_987654', 'T00/B00/SUPER_SECRET']
      },
      {
        name: 'Discord uppercase + :443 + query secret + bare path echo',
        rawUrl: 'https://DISCORD.COM:443/api/webhooks/123456789012/SUPER_SECRET_DISCORD_TOKEN_XYZ?wait=true&sig=SUPER_SECRET_QUERY_VAL_999',
        echoBody: 'invalid https://discord.com/api/webhooks/123456789012/SUPER_SECRET_DISCORD_TOKEN_XYZ?wait=true&sig=SUPER_SECRET_QUERY_VAL_999 bare=/api/webhooks/123456789012/SUPER_SECRET_DISCORD_TOKEN_XYZ q=SUPER_SECRET_QUERY_VAL_999',
        forbidden: ['SUPER_SECRET_DISCORD_TOKEN_XYZ', 'SUPER_SECRET_QUERY_VAL_999', '123456789012/SUPER_SECRET']
      }
    ];

    for (const tc of cases) {
      await withTempSyntheticRepo('pae-180-p14-', { 'sum.md': '' }, async (dir) => {
        const sumPath = path.join(dir, 'sum.md');
        const db = createReclaimAwareOvernightSql();
        const logs = [];
        const res = await runOvernightDigest({
          sql: db.sql, nowMs, retryDelayMs: 0, logger: { log: (m) => logs.push(String(m)), error: (m) => logs.push(String(m)) },
          fetchImpl: async () => new Response(tc.echoBody, { status: 400 }),
          env: {
            GITHUB_RUN_ID: 'run_p14', PREFLIGHT_UTC_DATE: '2026-12-23',
            STAGE0_RESULT: 'success', STAGE7_RESULT: 'failure', STAGE7_HTTP_STATUS: '502', STAGE7_ERROR_COUNT: '1',
            OVERNIGHT_ALERT_WEBHOOK_URL: tc.rawUrl, GITHUB_STEP_SUMMARY: sumPath
          }
        });
        assert.equal(res.webhook.sent, false);
        assert.equal(res.webhook.attempts, 1, 'HTTP 400 must not retry');
        const persistedRow = db.store.get(`${OVERNIGHT_STATE_CACHE_KIND}|US|digest:2026-12-23`);
        const combinedSurface = [
          res.webhook.error || '',
          res.webhook_delivery_error || '',
          JSON.stringify(persistedRow?.payload || {}),
          await readTempFileText(sumPath),
          logs.join('\n')
        ].join('\n');
        for (const secretFrag of tc.forbidden) {
          assert.equal(combinedSurface.includes(secretFrag), false, `${tc.name}: leaked "${secretFrag}"`);
        }
      });
    }
  });
});

describe('180.4 [P2-2] Recursive workers/wake-shield Hardcoded Production Machine-ID Ban', () => {
  it('rejects hardcoded machine ID in sibling wrangler.prod.toml and nested config/src files while ignoring node_modules', async () => {
    const base = await buildLiveBaselineRepoMap();
    const badId = 'm_agq2t32m5xv5joj67rqoze5h4u';

    for (const [relPath, content] of [
      ['workers/wake-shield/wrangler.prod.toml', `INSTABOX_MACHINE_ID = "${badId}"\n`],
      ['workers/wake-shield/config/prod.json', `{"machineId":"${badId}"}\n`],
      ['workers/wake-shield/src/nested/helper.mjs', `export const X = '${badId}';\n`]
    ]) {
      await withTempSyntheticRepo('pae-180-p22-', { ...base, [relPath]: content }, (root) => {
        assert.throws(
          () => verifyWorkflowVaultAndDualModeHygiene(root),
          new RegExp(`${relPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: hardcoded production machine ID is forbidden`),
          `Must reject hardcoded machine ID in ${relPath}`
        );
      });
    }

    await withTempSyntheticRepo('pae-180-p22-nm-', {
      ...base,
      'workers/wake-shield/node_modules/pkg/index.js': `module.exports = '${badId}';\n`
    }, (root) => {
      const ok = verifyWorkflowVaultAndDualModeHygiene(root);
      assert.equal(ok.ok, true, `node_modules under workers/wake-shield must be skipped: ${ok.errors.join(' | ')}`);
    });
  });
});
