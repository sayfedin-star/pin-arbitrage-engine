/**
 * tests/270-pr16b-wakeshield-compat-and-g4-locks.test.mjs
 *
 * PR-16B Lane 1 Offline Behavioral & Iron Gate G4 Locks (`<= 460/490 NL`, LF-only, 0 BOM, 0 `node:fs`, 0 public IPv4):
 *  270.1 `dispatchOvernightWorkflow` (`204` + `redirect: 'error'`, `301`/`302`/`307`/`308` non-retryable
 *        `REDIRECT_BLOCKED` + body cancel + 0 Location/secret leaks, `TypeError` 0-retry fail-closed diagnostics
 *        + secret redaction, `502 -> 204` 1-retry recovery & `502 -> 502` terminal JSON contract).
 *  270.2 `evaluateWakeShieldCronReadiness` (`strict: false` vs `strict: true` across `'0'`, missing, `'1'`,
 *        and direct-origin) + `runLiveReadOnlyVerification` with `REQUIRE_WAKE_SHIELD_CRON_READY: '1'`
 *        + bare-Node zero-third-party closure including `scripts/lib/verify-live-wake-shield.mjs`.
 *  270.3 `verifyWakeShieldRuntimeHygiene` (live repo, absent synthetic `wrangler.toml`, in-memory TOML +
 *        `workerSources` enforcement of `compatibility_date >= 2026-12-22`, `fetch_redirect_error`, & `17 1 * * *`).
 *  270.4 Gate `G4` synthetic YAML locks for `checkCiWorkflow` (`REQUIRE_WAKE_SHIELD_CRON_READY`) and
 *        Contract C1 `checkStageFailClosedGatesAndFanoutSplit` (Stage 6 Step 5 `rollup_refreshed || total_deleted`).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  dispatchOvernightWorkflow,
  handleScheduledOvernightTrigger
} from '../workers/wake-shield/src/scheduled-cron.mjs';
import { evaluateWakeShieldCronReadiness } from '../scripts/lib/verify-live-wake-shield.mjs';
import { evaluateWakeShieldCronReadiness as v6EvalCronReady } from '../scripts/lib/verify-live-v6-evaluators.mjs';
import { WAKE_SHIELD_PROTOCOL_REV } from '../scripts/lib/verify-live-evaluators.mjs';
import {
  evaluateWakeShieldCronReadiness as liveEvalCronReady,
  runLiveReadOnlyVerification
} from '../scripts/verify-live-readonly.mjs';
import { inspectStaticImportClosure } from '../scripts/check-module-dag.mjs';
import { verifyWakeShieldRuntimeHygiene } from '../scripts/lib/workflow-hygiene-wake-shield.mjs';
import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import { checkCiWorkflow } from '../scripts/lib/workflow-hygiene-ci.mjs';
import { checkStageFailClosedGatesAndFanoutSplit } from '../scripts/lib/workflow-hygiene-gates.mjs';
import { EXPECTED_WORKFLOWS, splitWorkflowJobs } from '../scripts/lib/workflow-hygiene-rules.mjs';
import { loadWorkflowText, withTempSyntheticRepo } from './helpers/mock-harness.mjs';

async function captureConsole(fn) {
  const origWarn = console.warn;
  const origError = console.error;
  const warns = [];
  const errors = [];
  const fmt = (args) => args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  console.warn = (...args) => { warns.push(fmt(args)); };
  console.error = (...args) => { errors.push(fmt(args)); };
  try {
    const value = await fn();
    return { value, warns, errors };
  } finally {
    console.warn = origWarn;
    console.error = origError;
  }
}

function makeMinimalLiveFetch({ healthHeaders = {} } = {}) {
  const mkJson = (obj, status = 200, extra = {}) => new Response(JSON.stringify(obj), {
    status, headers: { 'content-type': 'application/json', ...extra }
  });
  const mkHtml = (body) => new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
  const boot = (wid) => `<script>window.__PAE_ACTIVE_WORKSPACE_ID__ = ${wid};</script><script>window.__PAE_SSR_BOOTSTRAP__ = {"workspace_id":${wid}};</script>`;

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
    if (p === '/api/domains') return mkJson({ success: true, workspace_id: 1, domains: [], total: 0, overview: { total_domains: 0, top5_monopoly_pct: 0, baby_giants_count: 0, avg_pins_per_url: null } });
    if (p === '/api/domains/enrich-status' || p === '/api/domains/ads-status') return mkJson({ success: true, stats: { total_domains: 0, checked_domains: 0, percent_complete: 100 } });
    if (p === '/api/creators') return mkJson({ success: true, overview: { pins_tracked: 0, combined_reach: 0, total_impressions: 0 }, competitors: [] });
    if (p === '/api/watchlist') return mkJson({ success: true, items: [] });
    if (p === '/api/folders') return mkJson({ success: true, workspace_id: 1, folders: [] });
    if (p === '/api/newborn/candidates') return u.searchParams.get('folder_id') === '5.5' ? mkJson({ success: false }, 400) : mkJson({ success: true, candidates: [] });
    if (p === '/api/keywords') return mkJson({ success: true, keywords: [] });
    if (p === '/pulse' || p === '/pins/123456789012' || p.endsWith('/inbox')) return mkJson({ error: 'Not Found' }, 404);
    if (p === '/radar') return mkHtml(`<html>${boot(1)}Rising Pins Studio 24h 3d</html>`);
    if (p === '/discover') return mkHtml(`<html>${boot(1)}Workspace Defaults</html>`);
    if (p === '/domains') return mkHtml(`<html>${boot(1)}overview.total_domains overview.top5_monopoly_pct overview.baby_giants_count overview.avg_pins_per_url External Domains Linkless Domain Leaderboard <thead><th>1</th><th>2</th><th>3</th><th>4</th><th>5</th></thead></html>`);
    if (p === '/creators') return mkHtml(`<html>${boot(1)}Creators Radar All Creators 24h Surges Watchlisted</html>`);
    if (p === '/campaigns' || p.startsWith('/campaigns/')) return mkHtml(`<html>${boot(1)}Campaign Directory Cluster Velocity Rollup href="/campaigns/1/settings" /settings</html>`);
    if (p.startsWith('/pin/')) return mkHtml(`<html>${boot(1)}data-testid="pin-vision-tags-section" visibleLiveTags() data-testid="pin-campaign-provenance" uniqueTrackedCampaigns data-testid="personal-account-badge" Personal Account Removed · 404 data-testid="saved-by-removed-404-badge"</html>`);
    return mkHtml(`<html>${boot(1)}OK</html>`);
  };
}

describe('270.1 dispatchOvernightWorkflow — Redirect Block, TypeError Fail-Closed & Retry Recovery', () => {
  it('dispatches 204 with redirect: error, blocks 301/302/307/308 without retry/leak, fails closed on TypeError, and recovers 502 -> 204', async () => {
    assert.equal(typeof dispatchOvernightWorkflow, 'function');
    const token = 'ghp_Pr16bSecretDispatchTokenAlpha999';
    const fixedNow = Date.UTC(2026, 11, 30, 1, 17, 0);

    // 1. 204 success with redirect: 'error' & body cancel
    let seenInit = null;
    let cancelled204 = 0;
    const okRes = await dispatchOvernightWorkflow({
      githubToken: token,
      repo: 'sayfedin-star/pin-arbitrage-engine',
      ref: 'main',
      workflowFile: 'overnight-orchestrator.yml',
      scheduledForUtc: '2026-12-30T01:17:00.000Z',
      nowMs: fixedNow,
      fetchImpl: async (_url, init) => {
        seenInit = init;
        return { ok: true, status: 204, headers: new Headers(), bodyUsed: false, body: { cancel: async () => { cancelled204 += 1; } } };
      }
    });
    assert.deepEqual([okRes.dispatched, okRes.ok, okRes.status, okRes.attempts, cancelled204, seenInit?.redirect], [true, true, 204, 1, 1, 'error']);

    // 2. Defense-in-depth 301/302/307/308 rejection: 0 retries, body cancel, zero Location/secret leak
    for (const status of [301, 302, 307, 308]) {
      let calls = 0;
      let cancelled = 0;
      const sleeps = [];
      const secretLoc = `https://evil.example/steal?token=${token}&next=internal`;
      const { value: res3xx, errors } = await captureConsole(() => dispatchOvernightWorkflow({
        githubToken: token,
        scheduledForUtc: '2026-12-30T01:17:00.000Z',
        sleepImpl: async (ms) => { sleeps.push(ms); },
        fetchImpl: async () => {
          calls += 1;
          return {
            ok: false,
            status,
            headers: new Headers({ Location: secretLoc, 'X-Secret': token }),
            bodyUsed: false,
            body: { cancel: async () => { cancelled += 1; } }
          };
        }
      }));
      assert.deepEqual(res3xx, {
        dispatched: false,
        ok: false,
        status,
        attempts: 1,
        error: 'http_3xx_redirect_rejected',
        error_code: 'REDIRECT_BLOCKED',
        kind: 'redirect'
      });
      assert.deepEqual([calls, cancelled, sleeps.length, errors.length], [1, 1, 0, 1]);
      assert.equal(errors[0].includes('\n') || errors[0].includes('\r'), false);
      const logObj = JSON.parse(errors[0]);
      assert.deepEqual(
        [logObj.component, logObj.event, logObj.httpStatus, logObj.status, logObj.attempt, logObj.error_code],
        ['wake-shield:scheduled-cron', 'wake_shield_github_dispatch_redirect_blocked', status, status, 1, 'REDIRECT_BLOCKED']
      );
      assert.equal(errors[0].includes('evil.example'), false, 'Redirect Location must never leak');
      assert.equal(errors[0].includes(token), false, 'Secret token must never leak');
    }

    // 2b. handleScheduledOvernightTrigger throws exact HTTP 302 after 1 attempt(s) without overwriting errors.at(-1)
    const { errors: cron302Errors } = await captureConsole(async () => {
      await assert.rejects(
        () => handleScheduledOvernightTrigger(
          { scheduledTime: fixedNow },
          { GITHUB_TOKEN: token },
          {},
          {
            nowMs: fixedNow,
            sleepImpl: async () => {},
            fetchImpl: async () => new Response('redirecting', { status: 302, headers: { Location: `https://evil.example/${token}` } })
          }
        ),
        /HTTP 302 after 1 attempt\(s\): http_3xx_redirect_rejected/
      );
    });
    assert.equal(cron302Errors.length, 1);
    assert.equal(JSON.parse(cron302Errors[0]).event, 'wake_shield_github_dispatch_redirect_blocked');

    // 3. TypeError redirect fetch rejection -> 0 retries, FETCH_REDIRECT_ERROR, secret redacted
    let typeErrCalls = 0;
    const typeErrSleeps = [];
    const { value: typeRes, errors: typeErrors } = await captureConsole(() => dispatchOvernightWorkflow({
      githubToken: token,
      knownSecrets: ['ibk_extraSecretLeak270'],
      sleepImpl: async (ms) => { typeErrSleeps.push(ms); },
      fetchImpl: async () => {
        typeErrCalls += 1;
        throw new TypeError(`Fetch API cannot follow redirect with Bearer ${token} and ibk_extraSecretLeak270`);
      }
    }));
    assert.deepEqual(
      [typeErrCalls, typeErrSleeps.length, typeRes.dispatched, typeRes.status, typeRes.attempts, typeRes.error_code, typeRes.error_name],
      [1, 0, false, 0, 1, 'FETCH_REDIRECT_ERROR', 'TypeError']
    );
    assert.equal(typeErrors.length, 1);
    const typeLog = JSON.parse(typeErrors[0]);
    assert.deepEqual(
      [typeLog.component, typeLog.event, typeLog.httpStatus, typeLog.status, typeLog.attempt, typeLog.error_name, typeLog.error_code],
      ['wake-shield:scheduled-cron', 'github_dispatch_failed', 0, 0, 1, 'TypeError', 'FETCH_REDIRECT_ERROR']
    );
    const typeCombined = `${typeRes.error}\n${typeErrors[0]}`;
    assert.equal(typeCombined.includes(token), false);
    assert.equal(typeCombined.includes('ibk_extraSecretLeak270'), false);

    // 4. 502 -> 204 1-retry recovery & 502 -> 502 terminal diagnostics
    let retryCalls = 0;
    const retrySleeps = [];
    const { value: recRes, warns: recWarns } = await captureConsole(() => dispatchOvernightWorkflow({
      githubToken: token,
      sleepImpl: async (ms) => { retrySleeps.push(ms); },
      fetchImpl: async () => {
        retryCalls += 1;
        return retryCalls === 1 ? new Response('Bad Gateway', { status: 502 }) : new Response(null, { status: 204 });
      }
    }));
    assert.deepEqual([recRes.dispatched, recRes.status, recRes.attempts, retryCalls, recWarns.length], [true, 204, 2, 2, 1]);
    assert.deepEqual(retrySleeps, [1000]);

    const { value: termRes, errors: termErrors } = await captureConsole(() => dispatchOvernightWorkflow({
      githubToken: token,
      sleepImpl: async () => {},
      fetchImpl: async () => new Response(`Upstream 502 token=${token}`, { status: 502 })
    }));
    assert.deepEqual([termRes.dispatched, termRes.status, termRes.attempts, termRes.error_code, termRes.error_name], [false, 502, 2, 'HTTP_502', 'HttpError']);
    const termLog = JSON.parse(termErrors.at(-1));
    assert.deepEqual(
      [termLog.component, termLog.event, termLog.httpStatus, termLog.status, termLog.attempt, termLog.error_code, termLog.error_name],
      ['wake-shield:scheduled-cron', 'github_dispatch_failed', 502, 502, 2, 'HTTP_502', 'HttpError']
    );
    assert.equal(termErrors.at(-1).includes(token), false);
  });
});

describe('270.2 Wake-Shield Cron Readiness Fail-Closed Evaluator & Bare-Node Closure', () => {
  it('evaluates strict vs non-strict modes cleanly and fails closed runLiveReadOnlyVerification under REQUIRE_WAKE_SHIELD_CRON_READY=1', async () => {
    assert.strictEqual(v6EvalCronReady, evaluateWakeShieldCronReadiness);
    assert.strictEqual(liveEvalCronReady, evaluateWakeShieldCronReadiness);

    const closure = inspectStaticImportClosure('scripts/verify-live-readonly.mjs', process.cwd());
    assert.equal(closure.ok, true);
    assert.deepEqual([closure.bareThirdPartySpecifiers.length, closure.dynamicThirdPartySpecifiers.length], [0, 0]);
    assert.ok(closure.visitedFiles.includes('scripts/lib/verify-live-wake-shield.mjs'));

    // Direct origin (bypassed even when strict: true)
    for (const strict of [false, true]) {
      const direct = evaluateWakeShieldCronReadiness({ cfRayHeader: '', wakeShieldCronReadyHeader: '', strict });
      assert.deepEqual([direct.pass, direct.nonFatal, direct.state, direct.viaEdge], [true, true, 'bypassed_direct_origin', false]);
    }

    // Behind Cloudflare + ready='1'
    for (const strict of [false, true]) {
      const ready = evaluateWakeShieldCronReadiness({ cfRayHeader: '90a-CDG', wakeShieldCronReadyHeader: '1', strict });
      assert.deepEqual([ready.pass, ready.nonFatal, ready.state, ready.viaEdge, ready.cronReady], [true, false, 'ready', true, '1']);
    }

    // Behind Cloudflare + '0' vs missing header in non-strict vs strict
    const nonStrictZero = evaluateWakeShieldCronReadiness({ cfRayHeader: '90b-CDG', wakeShieldCronReadyHeader: '0', strict: false });
    assert.deepEqual([nonStrictZero.pass, nonStrictZero.nonFatal, nonStrictZero.state, nonStrictZero.cronReady, nonStrictZero.warning], [true, true, 'not_ready', '0', 'wake_shield_cron_secret_missing']);
    const strictZero = evaluateWakeShieldCronReadiness({ cfRayHeader: '90b-CDG', wakeShieldCronReadyHeader: '0', strict: true });
    assert.deepEqual([strictZero.pass, strictZero.nonFatal, strictZero.state, strictZero.cronReady, strictZero.warning, strictZero.error], [false, false, 'not_ready', '0', 'wake_shield_cron_secret_missing', 'wake_shield_cron_secret_missing']);

    const nonStrictMissing = evaluateWakeShieldCronReadiness({ cfRayHeader: '90c-CDG', wakeShieldCronReadyHeader: '', strict: false });
    assert.deepEqual([nonStrictMissing.pass, nonStrictMissing.nonFatal, nonStrictMissing.state, nonStrictMissing.cronReady, nonStrictMissing.warning], [true, true, 'not_ready', null, 'wake_shield_cron_header_missing']);
    const strictMissing = evaluateWakeShieldCronReadiness({ cfRayHeader: '90c-CDG', wakeShieldCronReadyHeader: '', strict: true });
    assert.deepEqual([strictMissing.pass, strictMissing.nonFatal, strictMissing.state, strictMissing.cronReady, strictMissing.warning, strictMissing.error], [false, false, 'not_ready', null, 'wake_shield_cron_header_missing', 'wake_shield_cron_header_missing']);

    // runLiveReadOnlyVerification end-to-end with REQUIRE_WAKE_SHIELD_CRON_READY: '1'
    const baseEnv = { APP_PUBLIC_URL: 'https://app.hymum.com', API_SECRET_KEY: 'sec_live_270', EXPECTED_SHA: 'abcdef1', REQUIRE_WAKE_SHIELD_CRON_READY: '1' };
    const passReport = await runLiveReadOnlyVerification(baseEnv, {
      fetchImpl: makeMinimalLiveFetch({ healthHeaders: { 'cf-ray': '901-CDG', 'x-pae-wake-shield-rev': WAKE_SHIELD_PROTOCOL_REV, 'x-pae-wake-shield-cron-ready': '1' } })
    });
    assert.equal(passReport.allPassed, true);

    for (const [label, extraHdrs, expectedErr] of [
      ['cron-ready=0', { 'cf-ray': '902-CDG', 'x-pae-wake-shield-rev': WAKE_SHIELD_PROTOCOL_REV, 'x-pae-wake-shield-cron-ready': '0' }, 'wake_shield_cron_secret_missing'],
      ['cron-ready missing', { 'cf-ray': '903-CDG', 'x-pae-wake-shield-rev': WAKE_SHIELD_PROTOCOL_REV }, 'wake_shield_cron_header_missing']
    ]) {
      const failReport = await runLiveReadOnlyVerification(baseEnv, { fetchImpl: makeMinimalLiveFetch({ healthHeaders: extraHdrs }) });
      const chk = failReport.checks.find((c) => c.name.startsWith('Cloudflare Wake-Shield Cron Readiness'));
      assert.deepEqual([failReport.allPassed, chk?.pass, chk?.data?.error], [false, false, expectedErr], `Strict mode must fail closed on ${label}`);
    }

    const directStrict = await runLiveReadOnlyVerification(
      { APP_PUBLIC_URL: 'http://127.0.0.1:3000', API_SECRET_KEY: 'sec_live_270', EXPECTED_SHA: 'abcdef1', REQUIRE_WAKE_SHIELD_CRON_READY: '1' },
      { fetchImpl: makeMinimalLiveFetch({ healthHeaders: {} }) }
    );
    assert.equal(directStrict.allPassed, true);
  });
});

describe('270.3 verifyWakeShieldRuntimeHygiene — Wrangler Compatibility & Cron Locks', () => {
  it('validates live repo, handles absent synthetic wrangler.toml cleanly, and enforces date/flag/cron locks in memory', async () => {
    const liveRes = verifyWakeShieldRuntimeHygiene({ rootDir: process.cwd() });
    assert.deepEqual(liveRes, { ok: true, errors: [] });

    await withTempSyntheticRepo('pae-270-nowrangler-', { 'README.md': 'ok\n' }, (tmpRoot) => {
      assert.deepEqual(verifyWakeShieldRuntimeHygiene({ rootDir: tmpRoot }), { ok: true, errors: [] });
    });

    const validToml = [
      'name = "pae-wake-shield"',
      'compatibility_date = "2026-12-22" # pinned',
      'compatibility_flags = [',
      '  "fetch_redirect_error",',
      ']',
      '[triggers]',
      'crons = ["17 1 * * *"]'
    ].join('\n');
    const srcWithRedirect = { 'scheduled-cron.mjs': "fetch(url, { method: 'POST', redirect: 'error' });" };
    assert.deepEqual(verifyWakeShieldRuntimeHygiene({ wranglerTomlText: validToml, workerSources: srcWithRedirect }), { ok: true, errors: [] });

    const cases = [
      ['stale compatibility_date', validToml.replace('2026-12-22', '2024-09-23'), /compatibility_date must be >= "2026-12-22"/],
      ['invalid calendar date', validToml.replace('2026-12-22', '2026-02-30'), /compatibility_date must be >= "2026-12-22"/],
      ['missing fetch_redirect_error flag', validToml.replace('"fetch_redirect_error",', '"nodejs_compat",'), /compatibility_flags must include "fetch_redirect_error".*scheduled-cron\.mjs/],
      ['missing compatibility_flags key', validToml.replace(/compatibility_flags = \[[\s\S]*?\]\n/, ''), /compatibility_flags must include "fetch_redirect_error"/],
      ['wrong cron schedule', validToml.replace('17 1 * * *', '17 3 * * *'), /\[triggers\] crons must include "17 1 \* \* \*"/],
      ['[[routes]] before top-level compat keys (P0-1)', 'name = "pae-wake-shield"\n[[routes]]\ncompatibility_date = "2026-12-22"\ncompatibility_flags = ["fetch_redirect_error"]\n[triggers]\ncrons = ["17 1 * * *"]\n', /compatibility_date must be >= "2026-12-22"[\s\S]*compatibility_flags must include "fetch_redirect_error"/],
      ['[[durable_objects.bindings]] splitting [triggers] crons (P0-1)', 'name = "pae-wake-shield"\ncompatibility_date = "2026-12-22"\ncompatibility_flags = ["fetch_redirect_error"]\n[triggers]\n[[durable_objects.bindings]]\ncrons = ["17 1 * * *"]\n', /\[triggers\] crons must include "17 1 \* \* \*"/]
    ];
    for (const [label, toml, pattern] of cases) {
      const sink = [];
      const res = verifyWakeShieldRuntimeHygiene({ wranglerTomlText: toml, workerSources: srcWithRedirect, errors: sink });
      assert.equal(res.ok, false, `Expected failure for ${label}`);
      assert.match(res.errors.join('\n'), pattern, `Expected pattern ${pattern} for ${label}`);
      assert.deepEqual(sink, res.errors);
    }
    const combinedArrayBypass = verifyWakeShieldRuntimeHygiene({
      wranglerTomlText: '[[routes]]\ncompatibility_date = "2026-12-22"\ncompatibility_flags = ["fetch_redirect_error"]\n[triggers]\n[[durable_objects.bindings]]\ncrons = ["17 1 * * *"]\n',
      workerSources: srcWithRedirect
    });
    assert.deepEqual([combinedArrayBypass.ok, combinedArrayBypass.errors.length], [false, 3]);
  });
});

describe('270.4 Gate G4 Synthetic YAML Locks — checkCiWorkflow & Stage 6 Step 5 Contract C1', () => {
  it('enforces REQUIRE_WAKE_SHIELD_CRON_READY in ci.yml Step 4 and Contract C1 Stage 6 Step 5 disjunction in overnight-orchestrator.yml', async () => {
    const ciText = await loadWorkflowText('ci.yml');
    const ciErrors = [];
    checkCiWorkflow(splitWorkflowJobs(ciText), ciText, ciErrors, { strictHardening: true });
    assert.deepEqual(ciErrors, []);

    const ciTrueText = ciText.replace("REQUIRE_WAKE_SHIELD_CRON_READY: '1'", "REQUIRE_WAKE_SHIELD_CRON_READY: 'true'");
    const ciTrueErrors = [];
    checkCiWorkflow(splitWorkflowJobs(ciTrueText), ciTrueText, ciTrueErrors, { strictHardening: true });
    assert.deepEqual(ciTrueErrors, []);

    for (const [label, mutated] of [
      ['missing REQUIRE_WAKE_SHIELD_CRON_READY', ciText.replace("          REQUIRE_WAKE_SHIELD_CRON_READY: '1'\n", '')],
      ['REQUIRE_WAKE_SHIELD_CRON_READY=0', ciText.replace("REQUIRE_WAKE_SHIELD_CRON_READY: '1'", "REQUIRE_WAKE_SHIELD_CRON_READY: '0'")],
      ['REQUIRE_WAKE_SHIELD_CRON_READY=false', ciText.replace("REQUIRE_WAKE_SHIELD_CRON_READY: '1'", "REQUIRE_WAKE_SHIELD_CRON_READY: 'false'")]
    ]) {
      const errs = [];
      checkCiWorkflow(splitWorkflowJobs(mutated), mutated, errs, { strictHardening: true });
      assert.ok(errs.some((e) => /Step 4 must set REQUIRE_WAKE_SHIELD_CRON_READY/i.test(e)), `Expected rejection for ${label}`);
    }

    await withTempSyntheticRepo('pae-270-bad-wrangler-', {
      'workers/wake-shield/wrangler.toml': 'name = "pae-wake-shield"\ncompatibility_date = "2024-09-23"\n[triggers]\ncrons = ["17 1 * * *"]\n'
    }, (badRoot) => {
      const errs = [];
      checkCiWorkflow(splitWorkflowJobs(ciText), ciText, errs, { strictHardening: true, rootDir: badRoot });
      assert.ok(errs.some((e) => /compatibility_date must be >= "2026-12-22"/.test(e)));
      assert.ok(errs.some((e) => /compatibility_flags must include "fetch_redirect_error"/.test(e)));
    });

    // P1-1: verifyWorkflowVaultAndDualModeHygiene(rootDir) threads rootDir to wrangler.toml hygiene
    const wfEntries = await Promise.all(EXPECTED_WORKFLOWS.map(async (n) => [`.github/workflows/${n}`, await loadWorkflowText(n)]));
    const synthRepoBase = {
      ...Object.fromEntries(wfEntries),
      '.github/actions/setup-db-bridge/action.yml': "inputs:\n  machine-id:\n    default: ''\n  db-hostname:\n    default: ''\n  shard-index:\n    default: ''\nruns:\n  using: 'node24'\n  main: 'main.mjs'\n  post: 'post.mjs'\n  post-if: 'always()'\n",
      '.github/actions/setup-db-bridge/main.mjs': 'export {};\n',
      '.github/actions/setup-db-bridge/post.mjs': 'export {};\n',
      '.github/actions/setup-pae-node/action.yml': "runs:\n  using: 'composite'\n  steps:\n    - uses: actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444\n    - uses: actions/cache@caa296126883cff596d87d8935842f9db880ef25\n      with:\n        path: node_modules\n        key: ${{ hashFiles('package.json', 'package-lock.json', 'scripts/patch-postgres.mjs') }}\n    - shell: bash\n      run: npm ci --omit=dev\n",
      '.github/actions/notify-fanout/action.yml': "inputs:\n  app-public-url:\n    required: true\n  api-secret-key:\n    required: true\n  scopes:\n    required: true\nruns:\n  using: 'node24'\n  main: 'main.mjs'\n",
      '.github/actions/notify-fanout/main.mjs': 'export {};\n'
    };
    await withTempSyntheticRepo('pae-270-vault-bad-wrangler-', {
      ...synthRepoBase,
      'workers/wake-shield/wrangler.toml': 'name = "pae-wake-shield"\ncompatibility_date = "2024-09-23"\n[triggers]\ncrons = ["17 3 * * *"]\n'
    }, (badRoot) => {
      assert.throws(
        () => verifyWorkflowVaultAndDualModeHygiene(badRoot),
        /compatibility_date must be >= "2026-12-22"[\s\S]*compatibility_flags must include "fetch_redirect_error"[\s\S]*\[triggers\] crons must include "17 1 \* \* \*"/
      );
    });

    // Contract C1 on overnight-orchestrator.yml Stage 6 Step 5
    const ovRaw = await loadWorkflowText('overnight-orchestrator.yml');
    const c1If = "if: success() && (steps.maint.outputs.rollup_refreshed == 'true' || (steps.maint.outputs.total_deleted != '' && steps.maint.outputs.total_deleted != '0'))";
    const step5IfRe = /if: success\(\) && [^\n]*rollup_refreshed == 'true'[^\n]*/;
    assert.match(ovRaw, step5IfRe, 'Expected Step 5 if: line in overnight-orchestrator.yml');
    const ovC1Valid = ovRaw.replace(step5IfRe, c1If);

    const validOvErrors = [];
    checkStageFailClosedGatesAndFanoutSplit('overnight-orchestrator.yml', splitWorkflowJobs(ovC1Valid), validOvErrors);
    assert.deepEqual(validOvErrors, []);

    const expectedSubstr = 'missing Step 5 global /api/cache/invalidate fallback';
    const badIfMutations = [
      ['legacy rollup_refreshed only', "if: success() && steps.maint.outputs.rollup_refreshed == 'true'"],
      ['unparenthesized || precedence bug', "if: success() && steps.maint.outputs.rollup_refreshed == 'true' || (steps.maint.outputs.total_deleted != '' && steps.maint.outputs.total_deleted != '0')"],
      ['missing empty-string guard', "if: success() && (steps.maint.outputs.rollup_refreshed == 'true' || steps.maint.outputs.total_deleted != '0')"],
      ['missing zero guard', "if: success() && (steps.maint.outputs.rollup_refreshed == 'true' || steps.maint.outputs.total_deleted != '')"],
      ['missing success() guard', "if: always() && (steps.maint.outputs.rollup_refreshed == 'true' || (steps.maint.outputs.total_deleted != '' && steps.maint.outputs.total_deleted != '0'))"],
      ['smuggled 3rd always-true branch', "if: success() && (steps.maint.outputs.rollup_refreshed == 'true' || (steps.maint.outputs.total_deleted != '' && steps.maint.outputs.total_deleted != '0') || true)"]
    ];
    for (const [label, badIf] of badIfMutations) {
      const mutated = ovC1Valid.replace(c1If, badIf);
      const errs = [];
      checkStageFailClosedGatesAndFanoutSplit('overnight-orchestrator.yml', splitWorkflowJobs(mutated), errs);
      assert.ok(errs.some((e) => e.includes(expectedSubstr)), `Expected "${expectedSubstr}" for ${label}, got: ${JSON.stringify(errs)}`);
    }

    const withWsId = ovC1Valid.replace("          event: 'domain_intelligence'", "          event: 'domain_intelligence'\n          workspace-id: '1'");
    const wsIdErrs = [];
    checkStageFailClosedGatesAndFanoutSplit('overnight-orchestrator.yml', splitWorkflowJobs(withWsId), wsIdErrs);
    assert.ok(wsIdErrs.some((e) => e.includes(expectedSubstr)));

    const strippedStep5 = ovC1Valid.replace(/\n      - name: 5\. Invalidate VPS Domains Cache[\s\S]*?(?=\n  # =+\n  # STAGE 7:)/, '\n');
    const strippedErrs = [];
    checkStageFailClosedGatesAndFanoutSplit('overnight-orchestrator.yml', splitWorkflowJobs(strippedStep5), strippedErrs);
    assert.ok(strippedErrs.some((e) => e.includes(expectedSubstr)));
  });
});
