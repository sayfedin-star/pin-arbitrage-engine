/**
 * tests/220-pr-b-wake-shield-v3-and-overnight-alerts.test.mjs
 *
 * PR-B (P1) Lane 4 Regression Suite (`<= 490 NL`, LF-only, 0 `node:fs`, 0 public IPv4):
 *  220.1 `ci.yml` Step 3b Automated Wake-Shield Deploy positive + negative workflow-hygiene mutations.
 *  220.2 `WAKE_SHIELD_PROTOCOL_REV = '2026-12-ws-v3'`, bare-Node import closures & Step 4 host-agnostic
 *        `x-pae-wake-shield-rev` evaluator (`cf-ray` present vs loopback without `cf-ray`).
 *  220.3 Dual cron drift anchors (`01:17` / `03:17` / `''`), `digest_manual:` truthy persistence &
 *        `readLatestPreviousOvernightDigest` isolation, and `wake_shield_missed_rescue` warning.
 *  220.4 Multi-workspace `phase1a_auth_degradation` gating (Guest-only WS + cookie-enabled WS),
 *        SQL scope verification, fatal PG error propagation, and Markdown + Webhook rendering.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isBuiltin } from 'node:module';

import { WAKE_SHIELD_PROTOCOL_REV as WORKER_REV } from '../workers/wake-shield/src/crypto-auth.mjs';
import { WAKE_SHIELD_PROTOCOL_REV as CAPSULE_REV } from '../scripts/instabox/probes.mjs';
import {
  WAKE_SHIELD_PROTOCOL_REV as EVAL_REV,
  evaluateWakeShieldEdgeRevision
} from '../scripts/lib/verify-live-evaluators.mjs';
import {
  WAKE_SHIELD_PROTOCOL_REV as LIVE_REV,
  evaluateWakeShieldEdgeRevision as liveEvalWakeShieldRev,
  runLiveReadOnlyVerification
} from '../scripts/verify-live-readonly.mjs';
import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import { EXPECTED_WORKFLOWS } from '../scripts/lib/workflow-hygiene-rules.mjs';
import { inspectStaticImportClosure } from '../scripts/lib/dag-file-hygiene.mjs';
import { resolvePreflightTriggerContext } from '../scripts/overnight-preflight.mjs';
import {
  OVERNIGHT_STATE_CACHE_KIND,
  writeOvernightDigestRow,
  readLatestPreviousOvernightDigest
} from '../src/modules/overnight/overnight-state-store.mjs';
import {
  evaluateOvernightAnomalies,
  runOvernightDigest,
  shouldFailClosedOvernightDigest,
  buildAnomalyWebhookPayload
} from '../scripts/overnight-digest.mjs';
import { createMockSql, loadWorkflowText, withTempSyntheticRepo } from './helpers/mock-harness.mjs';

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

function createStage8MockSql({
  cookieStats = { total_cookies: 2, enabled_cookies: 2, healthy_count: 2, cooldown_count: 0, expired_count: 0, total_daily_requests: 120, max_cookie_daily_requests: 80 },
  phase1aRows = [],
  dbSizeBytes = 100 * 1024 * 1024,
  throwOnQuery = null
} = {}) {
  const store = new Map();
  const keyOf = (kind, country, fk) => `${kind}|${country}|${fk}`;
  const sql = createMockSql((q, vals) => {
    if (typeof throwOnQuery === 'function') throwOnQuery(q, vals);
    if (/INSERT INTO public\.trends_cache/i.test(q)) {
      const k = keyOf(vals[0], vals[1], vals[2]);
      const row = { cache_kind: vals[0], country: vals[1], filter_key: vals[2], payload: unwrapParam(vals[3]), expires_at: vals[4], updated_at: vals[5] };
      store.set(k, row);
      return [{ payload: structuredClone(row.payload) }];
    }
    if (/UPDATE public\.trends_cache/i.test(q)) {
      const k = keyOf(vals[2], vals[3], vals[4]);
      const row = store.get(k);
      if (!row) return [];
      row.payload = { ...row.payload, ...unwrapParam(vals[0]) };
      row.updated_at = vals[1];
      return [{ payload: structuredClone(row.payload) }];
    }
    if (/DELETE FROM public\.trends_cache/i.test(q)) {
      const k = keyOf(vals[0], vals[1], vals[2]);
      return store.delete(k) ? [{ filter_key: vals[2] }] : [];
    }
    if (/FROM public\.trends_cache/i.test(q) && /filter_key LIKE 'digest:%'/i.test(q)) {
      const [upper, excludeRun] = [String(vals[2] || ''), vals[3] ? String(vals[3]) : null];
      const matches = [...store.values()]
        .filter((r) => r.cache_kind === OVERNIGHT_STATE_CACHE_KIND && r.country === 'US' && r.filter_key.startsWith('digest:') && r.filter_key < upper)
        .filter((r) => !excludeRun || String(r.payload?.github_run_id || '') !== excludeRun)
        .sort((a, b) => b.filter_key.localeCompare(a.filter_key));
      return matches.length > 0 ? [structuredClone(matches[0])] : [];
    }
    if (/FROM public\.workspace_cookie_pool/i.test(q)) return [cookieStats];
    if (/FROM public\.workspaces w[\s\S]*workspace_keywords/i.test(q)) return phase1aRows;
    if (/pg_database_size/i.test(q)) return [{ db_size_bytes: dbSizeBytes }];
    return [];
  });
  return { sql, store };
}

function makeMinimalLiveFetch({ healthHeaders = {} } = {}) {
  const mkJson = (obj, status = 200, extraHeaders = {}) => new Response(JSON.stringify(obj), {
    status, headers: { 'content-type': 'application/json', ...extraHeaders }
  });
  const mkHtml = (body) => new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
  const boot = (wid) => `<script id="pae-ssr-bootstrap" type="application/json">{"workspace_id":${wid}}</script><div data-active-workspace-id="${wid}"></div>`;

  return async (url) => {
    const u = new URL(String(url));
    const p = u.pathname;
    if (p === '/api/health') return mkJson({ status: 'healthy', commit: 'abcdef1' }, 200, healthHeaders);
    if (p === '/vendor/tailwind.css') return new Response('body{}', { status: 200, headers: { 'content-type': 'text/css' } });
    if (p === '/vendor/alpine.min.js') return new Response('window.Alpine={}', { status: 200, headers: { 'content-type': 'application/javascript' } });
    if (p === '/vendor/pae-icons.svg') return new Response('<svg></svg>', { status: 200, headers: { 'content-type': 'image/svg+xml' } });
    if (p === '/api/workspaces') return mkJson({ success: true, workspaces: [{ id: 1, name: 'Default', slug: 'default', is_default: true }] });
    if (p === '/api/workspaces/settings') return mkJson({ success: true, workspace_id: 1, settings: { min_repin_count: 1500, default_serp_top_n: 25 }, zone_a_guard: { parallel_mode: true } });
    if (p === '/api/workspaces/cookies') return mkJson({ success: true, workspace_id: 1, has_cookie: false, preview: '', zone_routing_mode: 'guest_zero_cookie_fallback', cookies: [] });
    if (p === '/api/pulse/24h' || p === '/api/pulse/3d') return mkJson({ success: true, breakout_pins: [] });
    if (/^\/api\/pulse\//.test(p)) return mkJson({ success: false, error: 'INVALID_WINDOW' }, 400);
    if (p === '/api/newborn/launchpad') return mkJson({ success: true, trends: [] });
    if (p === '/api/domains') return mkJson({ success: true, workspace_id: 1, domains: [], total_domains: 0, external_ranked_total: 0 });
    if (p === '/api/domains/enrich-status' || p === '/api/domains/ads-status') return mkJson({ success: true, status: 'idle' });
    if (p === '/api/creators') return mkJson({ success: true, overview: { pins_tracked: 0, combined_reach: 0, total_impressions: 0 }, competitors: [] });
    if (p === '/api/watchlist') return mkJson({ success: true, items: [] });
    if (p === '/api/folders') return mkJson({ success: true, workspace_id: 1, folders: [] });
    if (p === '/api/newborn/candidates') {
      if (u.searchParams.get('folder_id') === '5.5') return mkJson({ success: false }, 400);
      return mkJson({ success: true, candidates: [] });
    }
    if (p === '/api/keywords') return mkJson({ success: true, keywords: [] });
    if (p === '/pulse' || p === '/pins/123456789012' || p.endsWith('/inbox')) return mkJson({ error: 'Not Found' }, 404);
    if (p === '/radar') return mkHtml(`<html>${boot(1)}<h1>Rising Pins Studio</h1><span>24h</span><span>3d</span></html>`);
    if (p === '/discover') return mkHtml(`<html>${boot(1)}<h1>Workspace Defaults</h1></html>`);
    if (p === '/domains') return mkHtml(`<html>${boot(1)}<div class="kpi-card"></div><div class="kpi-card"></div><div class="kpi-card"></div><div class="kpi-card"></div><table><thead><tr><th>1</th><th>2</th><th>3</th><th>4</th><th>5</th></tr></thead></table></html>`);
    if (p === '/creators') return mkHtml(`<html>${boot(1)}Creators Radar All Creators 24h Surges Watchlisted</html>`);
    if (p === '/campaigns' || p.startsWith('/campaigns/')) return mkHtml(`<html>${boot(1)}Campaign Directory Cluster Velocity Rollup href="/campaigns/1/settings" /settings</html>`);
    if (p.startsWith('/pin/')) return mkHtml(`<html>${boot(1)}Pin Dossier</html>`);
    return mkHtml(`<html>${boot(1)}OK</html>`);
  };
}

describe('220.1 ci.yml Step 3b Wake-Shield Deploy Positive & Negative Workflow-Hygiene Locks', () => {
  it('passes live 10/27/27 workflow hygiene and rejects every Step 3b security/pinning/exposure regression', async () => {
    const live = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.deepEqual([live.ok, live.workflowCount, live.dbJobCount, live.setupActionCount, live.errors.length], [true, 10, 27, 27, 0]);

    const base = await buildLiveBaselineRepoMap();
    const ci = base['.github/workflows/ci.yml'];
    const idx3 = ci.indexOf('3. Automated Deploy to Origin Host (/data/app)');
    const idx3b = ci.indexOf('3b. Automated Deploy of Cloudflare Wake-Shield Edge Worker');
    const idx4 = ci.indexOf('4. Post-Deploy Live Read-Only Verification (ZERO MUTATIONS, Fail-Closed)');
    assert.ok(idx3 > 0 && idx3b > idx3 && idx4 > idx3b, 'Step 3b must sit strictly between Step 3 and Step 4');
    assert.match(ci.slice(idx3b, idx4), /npx --yes wrangler@4\.177\.0 deploy --config workers\/wake-shield\/wrangler\.toml/);

    const replaceStep3b = (transform) => ci.slice(0, idx3b) + transform(ci.slice(idx3b, idx4)) + ci.slice(idx4);
    const cases = [
      ['missing Step 3b', ci.slice(0, idx3b - 10) + ci.slice(idx4 - 10), /missing Step 3b/i],
      ['Step 3b missing deploy_and_verify in if:', replaceStep3b((s) => s.replace("&& inputs.mode == 'deploy_and_verify'", '')), /Step 3b if:/i],
      ['Step 3b unguarded main ref precedence bypass', replaceStep3b((s) => s.replace(
        "if: github.ref == 'refs/heads/main' && (github.event_name == 'push' || (github.event_name == 'workflow_dispatch' && inputs.mode == 'deploy_and_verify'))",
        "if: (github.event_name == 'push' && github.ref == 'refs/heads/main') || (github.event_name == 'workflow_dispatch' && inputs.mode == 'deploy_and_verify')"
      )), /Step 3b if:/i],
      ['Step 3b missing CLOUDFLARE_API_TOKEN fail-closed exit 1', replaceStep3b((s) => s.replace(
        /if \[ -z "\$\{CLOUDFLARE_API_TOKEN\}" \][\s\S]*?fi\n/, ''
      )), /CLOUDFLARE_API_TOKEN & CLOUDFLARE_ACCOUNT_ID/i],
      ['Step 3b missing CLOUDFLARE_ACCOUNT_ID env', replaceStep3b((s) => s.replace(
        '          CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}\n', ''
      )), /CLOUDFLARE_API_TOKEN & CLOUDFLARE_ACCOUNT_ID/i],
      ['Step 3b floating wrangler@latest', replaceStep3b((s) => s.replace('wrangler@4.177.0', 'wrangler@latest')), /semver-pinned/i],
      ['Step 3b conditional git diff HEAD~1 skip', replaceStep3b((s) => s.replace('echo "🚀', 'git diff HEAD~1 -- workers/wake-shield\n          echo "🚀')), /forbidding @latest and git diff/i],
      ['Step 3b third-party uses: inside Step 3..4 window', replaceStep3b((s) => s.replace('        run: |', '        uses: cloudflare/wrangler-action@0123456789abcdef0123456789abcdef01234567\n        run: |')), /0 third-party actions/i],
      ['Step 3b ${{ }} interpolation in run:', replaceStep3b((s) => s.replace('${CLOUDFLARE_ACCOUNT_ID}', '${{ secrets.CLOUDFLARE_ACCOUNT_ID }}')), /forbidden \$\{\{ \.\.\. \}\} interpolation inside run:/i],
      ['Step 4+ exposes CLOUDFLARE_API_TOKEN', ci.replace(
        '          API_SECRET_KEY: ${{ secrets.API_SECRET_KEY }}\n          APP_PUBLIC_URL:',
        '          API_SECRET_KEY: ${{ secrets.API_SECRET_KEY }}\n          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}\n          APP_PUBLIC_URL:'
      ), /Step 4\+.*CLOUDFLARE_API_TOKEN/i]
    ];

    for (const [label, mutatedCi, pattern] of cases) {
      await withTempSyntheticRepo('pae-220-ci-', { ...base, '.github/workflows/ci.yml': mutatedCi }, (root) => {
        assert.throws(() => verifyWorkflowVaultAndDualModeHygiene(root), pattern, `Expected rejection for: ${label}`);
      });
    }
  });
});

describe('220.2 Wake-Shield 2026-12-ws-v3 Parity, Bare-Node Closures & Host-Agnostic Step 4 Rev Check', () => {
  it('enforces 2026-12-ws-v3 parity, self-contained capsule/verifier closures, and fail-closed cf-ray vs loopback rev evaluation', async () => {
    assert.deepEqual([WORKER_REV, CAPSULE_REV, EVAL_REV, LIVE_REV], ['2026-12-ws-v3', '2026-12-ws-v3', '2026-12-ws-v3', '2026-12-ws-v3']);
    assert.strictEqual(liveEvalWakeShieldRev, evaluateWakeShieldEdgeRevision);

    const capsuleClosure = inspectStaticImportClosure('scripts/instabox/cli.mjs', process.cwd());
    assert.deepEqual([capsuleClosure.ok, capsuleClosure.bareThirdPartySpecifiers.length, capsuleClosure.dynamicThirdPartySpecifiers.length], [true, 0, 0]);
    assert.ok(capsuleClosure.visitedFiles.every((f) => f.startsWith('scripts/instabox/')));

    const liveClosure = inspectStaticImportClosure('scripts/verify-live-readonly.mjs', process.cwd());
    assert.deepEqual([liveClosure.ok, liveClosure.bareThirdPartySpecifiers.length, liveClosure.dynamicThirdPartySpecifiers.length], [true, 0, 0]);
    assert.ok(liveClosure.visitedFiles.includes('scripts/instabox/probes.mjs'));
    assert.equal(liveClosure.visitedFiles.some((f) => f.startsWith('workers/')), false);
    assert.ok(liveClosure.builtinSpecifiers.every((s) => s.startsWith('node:') && isBuiltin(s)));

    // Direct unit checks across cf-ray present vs loopback non-Cloudflare targets
    const okCf = evaluateWakeShieldEdgeRevision({ cfRayHeader: '90abc-CDG', wakeShieldRevHeader: '2026-12-ws-v3' });
    assert.deepEqual([okCf.pass, okCf.hasCfRay, okCf.reason, okCf.actualRev], [true, true, 'OK', '2026-12-ws-v3']);

    const missingCf = evaluateWakeShieldEdgeRevision({ cfRayHeader: '90abc-CDG', wakeShieldRevHeader: '' });
    assert.deepEqual([missingCf.pass, missingCf.hasCfRay, missingCf.reason], [false, true, 'MISSING_WAKE_SHIELD_REV']);

    const staleCf = evaluateWakeShieldEdgeRevision({ cfRayHeader: '90abc-CDG', wakeShieldRevHeader: '2026-04-ws-v2' });
    assert.deepEqual([staleCf.pass, staleCf.hasCfRay, staleCf.reason, staleCf.actualRev], [false, true, 'WAKE_SHIELD_REV_MISMATCH', '2026-04-ws-v2']);

    const loopbackClean = evaluateWakeShieldEdgeRevision({ cfRayHeader: '', wakeShieldRevHeader: '' });
    assert.deepEqual([loopbackClean.pass, loopbackClean.hasCfRay, loopbackClean.reason], [true, false, 'NON_CLOUDFLARE_TARGET']);

    const loopbackBadRev = evaluateWakeShieldEdgeRevision({ cfRayHeader: '', wakeShieldRevHeader: '2026-04-ws-v2' });
    assert.deepEqual([loopbackBadRev.pass, loopbackBadRev.hasCfRay, loopbackBadRev.reason], [false, false, 'WAKE_SHIELD_REV_MISMATCH']);

    const fromHeaders = evaluateWakeShieldEdgeRevision({
      responseHeaders: new Headers({ 'CF-Ray': '90def-FRA', 'X-PAE-Wake-Shield-Rev': '2026-12-ws-v3' })
    });
    assert.deepEqual([fromHeaders.pass, fromHeaders.hasCfRay, fromHeaders.actualRev], [true, true, '2026-12-ws-v3']);

    // End-to-end runLiveReadOnlyVerification Step 4 integration
    const revCheckName = 'Cloudflare Wake-Shield Edge Protocol Revision (x-pae-wake-shield-rev)';
    const cfPassReport = await runLiveReadOnlyVerification(
      { APP_PUBLIC_URL: 'https://app.hymum.com', API_SECRET_KEY: 'sec_live_220', EXPECTED_SHA: 'abcdef1' },
      { fetchImpl: makeMinimalLiveFetch({ healthHeaders: { 'cf-ray': '90aaa-CDG', 'x-pae-wake-shield-rev': '2026-12-ws-v3' } }) }
    );
    const cfPassCheck = cfPassReport.checks.find((c) => c.name === revCheckName);
    assert.ok(cfPassCheck && cfPassCheck.pass === true, `Expected passing edge rev check, got: ${JSON.stringify(cfPassCheck)}`);

    const cfFailReport = await runLiveReadOnlyVerification(
      { APP_PUBLIC_URL: 'https://app.hymum.com', API_SECRET_KEY: 'sec_live_220', EXPECTED_SHA: 'abcdef1' },
      { fetchImpl: makeMinimalLiveFetch({ healthHeaders: { 'cf-ray': '90bbb-CDG', 'x-pae-wake-shield-rev': '2026-04-ws-v2' } }) }
    );
    const cfFailCheck = cfFailReport.checks.find((c) => c.name === revCheckName);
    assert.deepEqual([cfFailReport.allPassed, cfFailCheck?.pass], [false, false]);

    const loopbackReport = await runLiveReadOnlyVerification(
      { APP_PUBLIC_URL: 'http://127.0.0.1:3000', API_SECRET_KEY: 'sec_live_220', EXPECTED_SHA: 'abcdef1' },
      { fetchImpl: makeMinimalLiveFetch({ healthHeaders: {} }) }
    );
    assert.equal(loopbackReport.checks.some((c) => c.name === revCheckName), false, 'Loopback without CF-Ray or rev header omits check cleanly');
  });
});

describe('220.3 Dual Cron Drift Anchors, digest_manual: Isolation & wake_shield_missed_rescue', () => {
  it('anchors wake_shield_cron/github_schedule/manual independently, isolates manual digests, and warns on GitHub rescue', async () => {
    const tDay = Date.parse('2026-12-25T03:20:00.000Z');
    const wsCtx = resolvePreflightTriggerContext({ GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_TRIGGER_ORIGIN: 'wake_shield_cron' }, { nowMs: tDay });
    const ghCtx = resolvePreflightTriggerContext({ GITHUB_EVENT_NAME: 'schedule' }, { nowMs: tDay });
    const manCtx = resolvePreflightTriggerContext(
      { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_TRIGGER_ORIGIN: 'manual', INPUT_SCHEDULED_FOR_UTC: '2026-12-25T01:17:00.000Z' },
      { nowMs: tDay }
    );
    assert.deepEqual(
      [wsCtx.scheduledForUtc, ghCtx.scheduledForUtc, manCtx.scheduledForUtc],
      ['2026-12-25T01:17:00.000Z', '2026-12-25T03:17:00.000Z', '']
    );

    // Automated writes digest:<date>; manual writes digest_manual:<date>:<id> and stays invisible to readLatestPreviousOvernightDigest
    const { sql, store } = createStage8MockSql();
    const autoRow = await writeOvernightDigestRow(sql, {
      utcDate: '2026-12-24', githubRunId: 'auto_24', triggerOrigin: 'wake_shield_cron',
      payload: { database: { db_size_bytes: 150 * 1024 * 1024 } }, nowMs: Date.parse('2026-12-24T04:00:00.000Z')
    });
    const manRow1 = await writeOvernightDigestRow(sql, {
      utcDate: '2026-12-24', githubRunId: 'man_24_a', triggerOrigin: 'manual',
      payload: { database: { db_size_bytes: 999 * 1024 * 1024 } }, nowMs: Date.parse('2026-12-24T12:00:00.000Z')
    });
    const manRow2 = await writeOvernightDigestRow(sql, {
      utcDate: '2026-12-24', githubRunId: null,
      payload: { trigger_origin: 'manual', database: { db_size_bytes: 888 * 1024 * 1024 } }, nowMs: Date.parse('2026-12-24T13:00:00.000Z')
    });
    assert.deepEqual([autoRow.filter_key, autoRow.is_manual], ['digest:2026-12-24', false]);
    assert.deepEqual([manRow1.filter_key, manRow1.is_manual], ['digest_manual:2026-12-24:man_24_a', true]);
    assert.equal(manRow2.is_manual, true);
    assert.match(manRow2.filter_key, /^digest_manual:2026-12-24:\d+$/);

    const prev = await readLatestPreviousOvernightDigest(sql, { beforeUtcDate: '2026-12-25' });
    assert.deepEqual([prev?.filter_key, prev?.payload?.database?.db_size_bytes], ['digest:2026-12-24', 150 * 1024 * 1024]);

    // Manual runOvernightDigest persists truthy digest_manual: without crashing or overwriting digest:<date>
    const manRes = await runOvernightDigest({
      sql, nowMs: Date.parse('2026-12-25T05:00:00.000Z'), logger: { log() {}, error() {} },
      env: {
        GITHUB_RUN_ID: 'man_25', PREFLIGHT_UTC_DATE: '2026-12-25', PREFLIGHT_TRIGGER_ORIGIN: 'manual',
        STAGE0_RESULT: 'success', STAGE1_RESULT: 'success', STAGE2_RESULT: 'success', STAGE3_RESULT: 'success',
        STAGE4_RESULT: 'success', STAGE5_RESULT: 'success', STAGE6_RESULT: 'success', STAGE7_RESULT: 'success'
      }
    });
    assert.deepEqual([manRes.persisted, manRes.severity, manRes.anomalies.length], [true, 'ok', 0]);
    assert.ok(store.has(`${OVERNIGHT_STATE_CACHE_KIND}|US|digest_manual:2026-12-25:man_25`));
    assert.equal(store.has(`${OVERNIGHT_STATE_CACHE_KIND}|US|digest:2026-12-25`), false);

    // GitHub backup schedule starting at 03:20 UTC (+3m past 03:17 anchor): emits wake_shield_missed_rescue warning ONLY (0 cron_drift_high, not critical)
    const rescueRes = await runOvernightDigest({
      sql, nowMs: Date.parse('2026-12-25T06:00:00.000Z'), logger: { log() {}, error() {} },
      env: {
        GITHUB_RUN_ID: 'gh_rescue_25', PREFLIGHT_UTC_DATE: '2026-12-25',
        PREFLIGHT_TRIGGER_ORIGIN: 'github_schedule', PREFLIGHT_SCHEDULED_FOR_UTC: '2026-12-25T03:17:00.000Z',
        PREFLIGHT_RUN_STARTED_AT: '2026-12-25T03:20:00.000Z',
        STAGE0_RESULT: 'success', STAGE1_RESULT: 'success', STAGE2_RESULT: 'success', STAGE3_RESULT: 'success',
        STAGE4_RESULT: 'success', STAGE5_RESULT: 'success', STAGE6_RESULT: 'success', STAGE7_RESULT: 'success'
      }
    });
    assert.deepEqual(
      [rescueRes.severity, rescueRes.anomalies.map((a) => a.code), rescueRes.cron_drift.drift_minutes, shouldFailClosedOvernightDigest(rescueRes)],
      ['warning', ['wake_shield_missed_rescue'], 3, false]
    );
    assert.ok(store.has(`${OVERNIGHT_STATE_CACHE_KIND}|US|digest:2026-12-25`));

    // RT-NEW-16: same-day 03:17 github_schedule rescue after 01:17 wake_shield_cron already fired must NOT increment consecutive_misses
    const firedKey = `${OVERNIGHT_STATE_CACHE_KIND}|US|wake_shield_state`;
    store.set(firedKey, {
      cache_kind: OVERNIGHT_STATE_CACHE_KIND, country: 'US', filter_key: 'wake_shield_state',
      payload: { armed: true, last_fired_utc_date: '2026-12-26', last_fired_at: '2026-12-26T01:17:02.000Z', consecutive_misses: 0, last_miss_utc_date: null },
      expires_at: '2027-12-26T00:00:00.000Z', updated_at: '2026-12-26T01:17:02.000Z'
    });
    const sameDayRescue = await runOvernightDigest({
      sql, nowMs: Date.parse('2026-12-26T06:00:00.000Z'), logger: { log() {}, error() {} },
      env: {
        GITHUB_RUN_ID: 'gh_rescue_26', PREFLIGHT_UTC_DATE: '2026-12-26',
        PREFLIGHT_TRIGGER_ORIGIN: 'github_schedule', PREFLIGHT_SCHEDULED_FOR_UTC: '2026-12-26T03:17:00.000Z',
        PREFLIGHT_RUN_STARTED_AT: '2026-12-26T03:20:00.000Z',
        STAGE0_RESULT: 'success', STAGE1_RESULT: 'success', STAGE2_RESULT: 'success', STAGE3_RESULT: 'success',
        STAGE4_RESULT: 'success', STAGE5_RESULT: 'success', STAGE6_RESULT: 'success', STAGE7_RESULT: 'success'
      }
    });
    assert.deepEqual([sameDayRescue.wake_shield_state.consecutive_misses, sameDayRescue.wake_shield_state.last_miss_utc_date], [0, null]);
  });
});

describe('220.4 Multi-Workspace phase1a_auth_degradation Gating, SQL Scope & Rendering', () => {
  it('suppresses Guest-only workspaces cleanly, fires on cookie-enabled Auth degradation (aggregate & per-WS), renders Markdown/Webhook & rethrows fatal PG errors', async () => {
    const nowMs = Date.parse('2026-12-25T05:00:00.000Z');
    const okStages = {
      GITHUB_RUN_ID: 'p1a_run', PREFLIGHT_UTC_DATE: '2026-12-25', PREFLIGHT_TRIGGER_ORIGIN: 'wake_shield_cron',
      PREFLIGHT_SCHEDULED_FOR_UTC: '2026-12-25T01:17:00.000Z', PREFLIGHT_RUN_STARTED_AT: '2026-12-25T01:17:05.000Z',
      STAGE0_RESULT: 'success', STAGE1_RESULT: 'success', STAGE2_RESULT: 'success', STAGE3_RESULT: 'success',
      STAGE4_RESULT: 'success', STAGE5_RESULT: 'success', STAGE6_RESULT: 'success', STAGE7_RESULT: 'success'
    };

    // 1. Pure Guest-only DB (enabled_cookies=0): 0 alerts + Markdown shows n/a (0 cookie-enabled workspaces)
    const guestOnlyDb = createStage8MockSql({
      cookieStats: { total_cookies: 0, enabled_cookies: 0, healthy_count: 0, cooldown_count: 0, expired_count: 0, total_daily_requests: 0, max_cookie_daily_requests: 0 },
      phase1aRows: []
    });
    const guestRes = await runOvernightDigest({ sql: guestOnlyDb.sql, nowMs, logger: { log() {}, error() {} }, env: okStages });
    assert.deepEqual([guestRes.severity, guestRes.anomalies.length], ['ok', 0]);
    assert.match(guestRes.markdown, /Phase 1A Auth-SERP Coverage \| n\/a \(0 cookie-enabled workspaces\)/);

    // Verify SQL query strictly scopes to enabled cookies (independent of Discovery-only guest_only_discovery)
    const p1aSqlCall = guestOnlyDb.sql.calls.find((c) => /FROM public\.workspaces w[\s\S]*workspace_keywords/i.test(c.sql));
    assert.ok(p1aSqlCall, 'Expected collectPhase1AAuthTelemetry SQL query');
    assert.match(p1aSqlCall.sql, /INNER JOIN public\.workspace_cookie_pool wcp/i);
    assert.doesNotMatch(p1aSqlCall.sql, /guest_only_discovery/i);
    assert.match(p1aSqlCall.sql, /HAVING COUNT\(wcp\.id\) FILTER \(WHERE wcp\.is_enabled = TRUE\) > 0/i);

    // 2. Mixed multi-workspace: WS1 Guest-only (excluded by SQL) + WS2 cookie-enabled clean (20/20 Auth) -> 0 alerts
    const healthyMixedDb = createStage8MockSql({
      phase1aRows: [{
        workspace_id: 2, enabled_cookies: 2, crawled_keywords_today: 20, clean_auth_keywords_today: 20,
        soft_blocked_today: 0, partial_today: 0, missing_auth_today: 0, degraded_keywords_today: 0
      }]
    });
    const healthyRes = await runOvernightDigest({ sql: healthyMixedDb.sql, nowMs, logger: { log() {}, error() {} }, env: okStages });
    assert.deepEqual([healthyRes.severity, healthyRes.anomalies.length, healthyRes.phase1a_auth.cookie_enabled_workspaces], ['ok', 0, 1]);
    assert.match(healthyRes.markdown, /Phase 1A Auth-SERP Coverage \| clean=20\/20 \(degraded=0, soft_blocked=0, partial=0, missing_auth=0, cookie_ws=1\)/);

    // 3. Zero clean Auth despite crawls in cookie-enabled WS2 -> warning phase1a_auth_degradation + webhook summary fields
    const zeroAuthDb = createStage8MockSql({
      phase1aRows: [{
        workspace_id: 2, enabled_cookies: 2, crawled_keywords_today: 12, clean_auth_keywords_today: 0,
        soft_blocked_today: 4, partial_today: 8, missing_auth_today: 12, degraded_keywords_today: 12
      }]
    });
    const zeroAuthRes = await runOvernightDigest({ sql: zeroAuthDb.sql, nowMs, logger: { log() {}, error() {} }, env: okStages });
    const zAnom = zeroAuthRes.anomalies.find((a) => a.code === 'phase1a_auth_degradation');
    assert.deepEqual(
      [zeroAuthRes.severity, zAnom?.severity, zAnom?.clean_auth_keywords_today, zAnom?.crawled_keywords_today, shouldFailClosedOvernightDigest(zeroAuthRes)],
      ['warning', 'warning', 0, 12, false]
    );
    const whPayload = buildAnomalyWebhookPayload(zeroAuthRes);
    assert.deepEqual(
      [whPayload.summary.phase1a_cookie_enabled_workspaces, whPayload.summary.phase1a_crawled_keywords_today, whPayload.summary.phase1a_clean_auth_keywords_today, whPayload.summary.phase1a_degraded_keywords_today, whPayload.summary.phase1a_degraded_ratio],
      [1, 12, 0, 12, 1]
    );

    // 4. Per-workspace threshold lock: WS2 healthy (100/100) + cookie-enabled WS3 degraded (7/10, 30% >= 25%) despite overall 2.7%
    const perWsDb = createStage8MockSql({
      cookieStats: { total_cookies: 4, enabled_cookies: 4, healthy_count: 4, cooldown_count: 0, expired_count: 0, total_daily_requests: 300, max_cookie_daily_requests: 120 },
      phase1aRows: [
        { workspace_id: 2, enabled_cookies: 2, crawled_keywords_today: 100, clean_auth_keywords_today: 100, soft_blocked_today: 0, partial_today: 0, missing_auth_today: 0, degraded_keywords_today: 0 },
        { workspace_id: 3, enabled_cookies: 2, crawled_keywords_today: 10, clean_auth_keywords_today: 7, soft_blocked_today: 1, partial_today: 2, missing_auth_today: 3, degraded_keywords_today: 3 }
      ]
    });
    const perWsRes = await runOvernightDigest({ sql: perWsDb.sql, nowMs, logger: { log() {}, error() {} }, env: okStages });
    const perWsAnom = perWsRes.anomalies.find((a) => a.code === 'phase1a_auth_degradation');
    assert.deepEqual([perWsRes.severity, perWsAnom?.degraded_workspace_ids], ['warning', [3]]);

    // 5. Below-threshold (20% < 25%) and enabled_cookies=0 suppression locks
    const belowRes = evaluateOvernightAnomalies({
      cookie_pool: { enabled_cookies: 2, total_cookies: 2, healthy_count: 2 },
      phase1a_auth: { cookie_enabled_workspaces: 1, enabled_cookies: 2, crawled_keywords_today: 20, clean_auth_keywords_today: 16, degraded_keywords_today: 4, workspaces: [{ workspace_id: 2, enabled_cookies: 2, crawled_keywords_today: 20, clean_auth_keywords_today: 16, degraded_keywords_today: 4 }] }
    });
    assert.equal(belowRes.anomalies.some((a) => a.code === 'phase1a_auth_degradation'), false);

    const suppressedRes = evaluateOvernightAnomalies({
      cookie_pool: { enabled_cookies: 0, total_cookies: 0, healthy_count: 0 },
      phase1a_auth: { cookie_enabled_workspaces: 1, enabled_cookies: 2, crawled_keywords_today: 10, clean_auth_keywords_today: 0, degraded_keywords_today: 10 }
    });
    assert.equal(suppressedRes.anomalies.some((a) => a.code === 'phase1a_auth_degradation'), false, 'enabled_cookies=0 must strictly suppress phase1a_auth_degradation');

    // 6. Fatal PG error (42P01) inside collectPhase1AAuthTelemetry propagates cleanly
    const fatalErr = Object.assign(new Error('relation "workspace_keywords" does not exist'), { code: '42P01' });
    const fatalDb = createStage8MockSql({ throwOnQuery: (q) => { if (/FROM public\.workspaces w[\s\S]*workspace_keywords/i.test(q)) throw fatalErr; } });
    await assert.rejects(() => runOvernightDigest({ sql: fatalDb.sql, nowMs, logger: { log() {}, error() {} }, env: okStages }), (e) => e === fatalErr);
  });
});
