/**
 * tests/176-pr38-wake-shield-cron-and-machine-id.test.mjs
 *
 * PR #38 Pillars 1A & 4 Offline Behavioral Regression Suite (<= 490 NL, zero node:fs, zero public IPs):
 *   1. Hardcoded MACHINE_ID removal (`origin-proxy.mjs`, `index.mjs`): missing/blank/malformed
 *      `INSTABOX_MACHINE_ID` fails gracefully (`no_machine_id` / `missing_machine_id`) with 0 calls
 *      to `api.instabox.sh` (never dials `/v1/machines/undefined` or `/v1/machines/`).
 *   2. Deterministic Cloudflare Cron Trigger (`17 1 * * *`) via `scheduled()` & `handleScheduledOvernightTrigger`:
 *      preemptive best-effort InstaBox wake (`force: true`), GitHub REST `workflow_dispatch` contract,
 *      fail-closed token/repo/ref/workflowFile validation, `redirect: 'error'`, `AbortSignal` timeout,
 *      bounded stream read/cancel `<= 4096` chars, 1 transient retry with `Retry-After <= 5s`,
 *      secret redaction, and throwing Error on terminal failure.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import wakeShieldWorker, { _resetWakeShieldState } from '../workers/wake-shield/src/index.mjs';
import * as originProxy from '../workers/wake-shield/src/origin-proxy.mjs';
import { handleScheduledOvernightTrigger } from '../workers/wake-shield/src/scheduled-cron.mjs';
import { withMockedGlobalFetch } from './helpers/mock-harness.mjs';

const BASE_AUTH_ENV = {
  SHIELD_PIN: 'pr38-shield-pin-6123',
  API_SECRET_KEY: 'pr38-origin-api-secret-9981',
  INSTABOX_API_KEY: 'ibk_pr38_instabox_secret_7711'
};

async function captureConsole(fn) {
  const origError = console.error;
  const origWarn = console.warn;
  const errors = [];
  const warns = [];
  console.error = (...args) => { errors.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
  console.warn = (...args) => { warns.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
  try {
    const value = await fn();
    return { value, errors, warns };
  } finally {
    console.error = origError;
    console.warn = origWarn;
  }
}

function makeStreamingErrorResponse(chunks, status = 500, headers = {}) {
  let idx = 0;
  let cancelled = false;
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    pull(controller) {
      if (idx >= chunks.length) { controller.close(); return; }
      controller.enqueue(encoder.encode(chunks[idx++]));
    },
    cancel() { cancelled = true; }
  });
  return {
    response: new Response(stream, { status, headers }),
    wasCancelled: () => cancelled,
    chunksPulled: () => idx
  };
}

describe('176A. PR #38 Pillar 4 — Removed Hardcoded MACHINE_ID & Graceful Missing-Secret Guard', () => {
  it('1. removes MACHINE_ID export and fails gracefully with zero api.instabox.sh calls when INSTABOX_MACHINE_ID is missing or invalid', async () => {
    assert.equal('MACHINE_ID' in originProxy, false, 'Hardcoded MACHINE_ID export must be removed from origin-proxy.mjs');

    _resetWakeShieldState();
    let outboundCalls = 0;
    await withMockedGlobalFetch(async () => {
      outboundCalls += 1;
      return new Response('{}', { status: 200 });
    }, async () => {
      for (const badId of [undefined, null, '', '   ', '../escape', 'a/b', 'm_ok\r\n', 'm_ok\0']) {
        const res = await originProxy.triggerInstaBoxWake(badId, BASE_AUTH_ENV.INSTABOX_API_KEY, { force: true });
        assert.deepEqual(res, {
          triggered: false, state: 'resuming', phase: 'no_machine_id', errorCode: 'missing_machine_id'
        });
      }
    });
    assert.equal(outboundCalls, 0, 'triggerInstaBoxWake must NEVER dial api.instabox.sh when machineId is absent/invalid');
  });

  it('2. prevents Worker fetch paths (cold 502, wake-status?meta=1, PIN login) from dialing /v1/machines/undefined without INSTABOX_MACHINE_ID', async () => {
    _resetWakeShieldState();
    const envWithoutMachineId = { ...BASE_AUTH_ENV };
    const instaboxUrls = [];
    const waitUntilPromises = [];
    const ctx = { waitUntil(p) { waitUntilPromises.push(p); } };

    await withMockedGlobalFetch(async (reqOrUrl, init) => {
      const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl, init);
      if (req.url.includes('api.instabox.sh')) {
        instaboxUrls.push(req.url);
        return new Response('{}', { status: 200 });
      }
      return new Response('Bad Gateway', { status: 502 });
    }, async () => {
      const coldRes = await wakeShieldWorker.fetch(
        new Request('https://app.hymum.com/api/overview', { headers: { 'x-api-key': envWithoutMachineId.API_SECRET_KEY } }),
        envWithoutMachineId, ctx
      );
      await Promise.all(waitUntilPromises);
      assert.equal(coldRes.status, 503);
      const coldBody = await coldRes.json();
      assert.deepEqual([coldBody.error, coldBody.phase, coldBody.errorCode], ['INSTANCE_WAKING', 'no_machine_id', 'missing_machine_id']);

      const statusRes = await wakeShieldWorker.fetch(
        new Request('https://app.hymum.com/api/shield-wake-status?meta=1', { headers: { 'x-api-key': envWithoutMachineId.API_SECRET_KEY } }),
        envWithoutMachineId, ctx
      );
      assert.equal(statusRes.status, 200);
      const statusBody = await statusRes.json();
      assert.deepEqual([statusBody.ready, statusBody.phase, statusBody.errorCode], [false, 'no_machine_id', 'missing_machine_id']);

      const authRes = await wakeShieldWorker.fetch(
        new Request('https://app.hymum.com/api/shield-auth', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.38' },
          body: JSON.stringify({ pin: envWithoutMachineId.SHIELD_PIN })
        }),
        envWithoutMachineId, ctx
      );
      await Promise.all(waitUntilPromises);
      assert.equal(authRes.status, 200);
      assert.match(authRes.headers.get('Set-Cookie') || '', /^pae_shield_auth=/);
    });
    assert.deepEqual(instaboxUrls, [], 'No InstaBox URL must be dialed without INSTABOX_MACHINE_ID');

    // Trimmed secret INSTABOX_MACHINE_ID routes cleanly to /v1/machines/<id>/resume
    _resetWakeShieldState();
    const validDialUrls = [];
    const envWithTrimmedId = { ...BASE_AUTH_ENV, INSTABOX_MACHINE_ID: '  m_secret_runtime_vm  ' };
    await withMockedGlobalFetch(async (reqOrUrl, init) => {
      const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl, init);
      if (req.url.includes('api.instabox.sh')) {
        validDialUrls.push(`${req.method} ${req.url}`);
        if (req.method === 'GET') return new Response(JSON.stringify({ state: 'paused' }), { status: 200 });
        return new Response(JSON.stringify({ id: 'op_trim', state: 'resuming', phase: 'booting' }), { status: 202 });
      }
      return new Response('Bad Gateway', { status: 502 });
    }, async () => {
      const res = await wakeShieldWorker.fetch(
        new Request('https://app.hymum.com/api/overview', { headers: { 'x-api-key': envWithTrimmedId.API_SECRET_KEY } }),
        envWithTrimmedId, {}
      );
      assert.equal(res.status, 503);
      assert.equal((await res.json()).errorCode, null);
    });
    assert.deepEqual(validDialUrls, [
      'GET https://api.instabox.sh/v1/machines/m_secret_runtime_vm',
      'POST https://api.instabox.sh/v1/machines/m_secret_runtime_vm/resume'
    ]);
    _resetWakeShieldState();
  });
});

describe('176B. PR #38 Pillar 1A — Deterministic Cloudflare Cron Trigger (17 1 * * *)', () => {
  it('1. wires Worker default.scheduled(), preemptively force-wakes InstaBox, and dispatches overnight-orchestrator.yml with exact contract', async () => {
    assert.equal(typeof wakeShieldWorker.scheduled, 'function');
    _resetWakeShieldState();

    const calls = [];
    let cancelled204 = 0;
    const scheduledTime = Date.UTC(2026, 3, 15, 1, 17, 0);
    const env = { ...BASE_AUTH_ENV, INSTABOX_MACHINE_ID: 'm_cron_vm_01', GITHUB_TOKEN: 'ghp_pr38CronSecretTokenValue987654' };

    await withMockedGlobalFetch(async (url, init = {}) => {
      const urlStr = String(url);
      const method = String(init.method || 'GET').toUpperCase();
      calls.push({ url: urlStr, method, init });
      if (urlStr.includes('api.instabox.sh')) {
        if (method === 'GET') return new Response(JSON.stringify({ state: 'paused' }), { status: 200 });
        return new Response(JSON.stringify({ id: 'op_cron_wake', state: 'resuming', phase: 'booting' }), { status: 202 });
      }
      if (urlStr.includes('api.github.com')) {
        return { ok: true, status: 204, headers: new Headers(), bodyUsed: false, body: { cancel: async () => { cancelled204 += 1; } } };
      }
      return new Response('Not Found', { status: 404 });
    }, async () => {
      // Prime throttle window, then prove scheduled() still wakes via force: true
      await originProxy.triggerInstaBoxWake(env.INSTABOX_MACHINE_ID, env.INSTABOX_API_KEY);
      const wakeCallsBefore = calls.length;

      const result = await wakeShieldWorker.scheduled({ scheduledTime, cron: '17 1 * * *' }, env, {});
      assert.deepEqual(
        [result.ok, result.status, result.attempts, result.scheduledForUtc, result.wakeAttempted, result.wakeTriggered, cancelled204],
        [true, 204, 1, '2026-04-15T01:17:00.000Z', true, true, 1]
      );

      const cronCalls = calls.slice(wakeCallsBefore);
      assert.equal(cronCalls.filter((c) => c.url.includes('api.instabox.sh')).length, 2, 'force: true must bypass throttle');
      const ghCall = cronCalls.find((c) => c.url.includes('api.github.com'));
      assert.ok(ghCall);
      assert.equal(ghCall.method, 'POST');
      assert.equal(ghCall.url, 'https://api.github.com/repos/sayfedin-star/pin-arbitrage-engine/actions/workflows/overnight-orchestrator.yml/dispatches');
      assert.equal(ghCall.init.redirect, 'error');
      assert.ok(ghCall.init.signal instanceof AbortSignal);
      assert.equal(ghCall.init.headers.Authorization, `Bearer ${env.GITHUB_TOKEN}`);
      assert.equal(ghCall.init.headers.Accept, 'application/vnd.github+json');
      assert.equal(ghCall.init.headers['X-GitHub-Api-Version'], '2022-11-28');
      assert.deepEqual(JSON.parse(ghCall.init.body), {
        ref: 'main',
        inputs: { workspace_id: 'all', trigger_origin: 'wake_shield_cron', scheduled_for_utc: '2026-04-15T01:17:00.000Z' }
      });
    });
    _resetWakeShieldState();
  });

  it('2. supports GITHUB_PAT fallback, custom repo/ref, scheduledTime UTC fallback, and dispatches even when InstaBox wake is skipped or fails', async () => {
    _resetWakeShieldState();
    const fixedNow = Date.UTC(2026, 3, 16, 1, 17, 5);

    const patCalls = [];
    await withMockedGlobalFetch(async (url, init = {}) => {
      patCalls.push({ url: String(url), init });
      return new Response(null, { status: 204 });
    }, async () => {
      const res = await handleScheduledOvernightTrigger(
        { scheduledTime: Number.NaN },
        {
          GITHUB_TOKEN: '   ', GITHUB_PAT: '  github_pat_pr38FallbackToken999  ',
          GITHUB_REPOSITORY: 'custom-org/custom-repo', OVERNIGHT_WORKFLOW_REF: 'release-v6.7'
        },
        {}, { nowMs: fixedNow }
      );
      assert.deepEqual(
        [res.ok, res.wakeAttempted, res.repo, res.ref, res.scheduledForUtc],
        [true, false, 'custom-org/custom-repo', 'release-v6.7', '2026-04-16T01:17:05.000Z']
      );
    });
    assert.equal(patCalls.length, 1);
    assert.equal(patCalls[0].url, 'https://api.github.com/repos/custom-org/custom-repo/actions/workflows/overnight-orchestrator.yml/dispatches');
    assert.equal(patCalls[0].init.headers.Authorization, 'Bearer github_pat_pr38FallbackToken999');
    assert.equal(JSON.parse(patCalls[0].init.body).ref, 'release-v6.7');

    // InstaBox pre-wake failure MUST NEVER block GitHub dispatch
    _resetWakeShieldState();
    const failWakeCalls = [];
    await withMockedGlobalFetch(async (url) => {
      const urlStr = String(url);
      failWakeCalls.push(urlStr);
      if (urlStr.includes('api.instabox.sh')) throw new Error('InstaBox unreachable with ibk_pr38_instabox_secret_7711');
      return new Response(null, { status: 204 });
    }, async () => {
      const res = await handleScheduledOvernightTrigger(
        { scheduledTime: fixedNow },
        { INSTABOX_MACHINE_ID: 'm_fail_wake', INSTABOX_API_KEY: BASE_AUTH_ENV.INSTABOX_API_KEY, GITHUB_TOKEN: 'ghp_pr38DispatchStillRuns1111' },
        {}, { nowMs: fixedNow }
      );
      assert.deepEqual([res.ok, res.wakeAttempted, res.wakeTriggered], [true, true, false]);
    });
    assert.ok(failWakeCalls.some((u) => u.includes('api.instabox.sh')));
    assert.ok(failWakeCalls.some((u) => u.includes('api.github.com')));
    _resetWakeShieldState();
  });

  it('3. fails closed with sanitized errors and zero outbound fetches on missing/malformed token, repo, ref, or workflowFile', async () => {
    let fetchCalls = 0;
    const validToken = 'ghp_validTokenMustNeverLeak12345';

    await withMockedGlobalFetch(async () => {
      fetchCalls += 1;
      return new Response(null, { status: 204 });
    }, async () => {
      const invalidCases = [
        ['missing token', { INSTABOX_MACHINE_ID: 'm_1', INSTABOX_API_KEY: 'ibk_1' }, {}],
        ['whitespace token', { GITHUB_TOKEN: '   ', GITHUB_PAT: '\t ' }, {}],
        ['CRLF token', { GITHUB_TOKEN: `${validToken}\r\nX-Inject: 1` }, {}],
        ['NUL PAT', { GITHUB_PAT: `${validToken}\0` }, {}],
        ['repo traversal ..', { GITHUB_TOKEN: validToken, GITHUB_REPOSITORY: 'org/../evil' }, {}],
        ['repo missing slash', { GITHUB_TOKEN: validToken, GITHUB_REPOSITORY: 'just-owner' }, {}],
        ['repo extra slash', { GITHUB_TOKEN: validToken, GITHUB_REPOSITORY: 'a/b/c' }, {}],
        ['repo query injection', { GITHUB_TOKEN: validToken, GITHUB_REPOSITORY: 'a/b?x=1' }, {}],
        ['repo CRLF', { GITHUB_TOKEN: validToken, GITHUB_REPOSITORY: 'sayfedin-star/pin-arbitrage-engine\r\n' }, {}],
        ['ref traversal ..', { GITHUB_TOKEN: validToken, OVERNIGHT_WORKFLOW_REF: '../main' }, {}],
        ['ref slash', { GITHUB_TOKEN: validToken, OVERNIGHT_WORKFLOW_REF: 'feature/evil' }, {}],
        ['ref CRLF', { GITHUB_TOKEN: validToken, OVERNIGHT_WORKFLOW_REF: 'main\n' }, {}],
        ['ref NUL', { GITHUB_TOKEN: validToken, OVERNIGHT_WORKFLOW_REF: 'main\0' }, {}],
        ['workflow traversal ..', { GITHUB_TOKEN: validToken }, { workflowFile: '../evil.yml' }],
        ['workflow slash', { GITHUB_TOKEN: validToken }, { workflowFile: 'sub/overnight.yml' }],
        ['workflow non-yaml', { GITHUB_TOKEN: validToken }, { workflowFile: 'overnight.txt' }],
        ['workflow CRLF', { GITHUB_TOKEN: validToken }, { workflowFile: 'overnight.yml\r\n' }]
      ];
      for (const [label, env, opts] of invalidCases) {
        await assert.rejects(
          () => handleScheduledOvernightTrigger({ scheduledTime: Date.UTC(2026, 3, 15, 1, 17, 0) }, env, {}, opts),
          (err) => {
            assert.ok(err instanceof Error, `Expected Error for ${label}`);
            assert.equal(err.message.includes(validToken), false, `Token leaked in ${label}`);
            return true;
          },
          `Expected fail-closed rejection for ${label}`
        );
      }
    });
    assert.equal(fetchCalls, 0, 'Fail-closed config validation must issue zero outbound fetches');
  });

  it('4. retries once on 5xx, 429 (bounded Retry-After <= 5s), and transient network error; never retries 4xx or redirect errors', async () => {
    const fixedNow = Date.UTC(2026, 3, 15, 1, 17, 0);
    const token = 'ghp_pr38RetryTestSecretToken777';

    // (a) HTTP 503 then 204 -> retries once (1000ms) and cancels attempt-1 body
    let attempt503 = 0;
    let cancelledFirst = 0;
    const sleeps503 = [];
    const { value: res503, warns: warns503 } = await captureConsole(() =>
      withMockedGlobalFetch(async () => {
        attempt503 += 1;
        if (attempt503 === 1) {
          return { ok: false, status: 503, headers: new Headers(), bodyUsed: false, body: { cancel: async () => { cancelledFirst += 1; } } };
        }
        return new Response(null, { status: 204 });
      }, () => handleScheduledOvernightTrigger(
        { scheduledTime: fixedNow }, { GITHUB_TOKEN: token }, {},
        { nowMs: fixedNow, sleepImpl: async (ms) => { sleeps503.push(ms); } }
      ))
    );
    assert.deepEqual([res503.ok, res503.attempts, cancelledFirst, warns503.length], [true, 2, 1, 1]);
    assert.deepEqual(sleeps503, [1000]);

    // (b) HTTP 429 Retry-After numeric, capped at 5000ms, HTTP-date, and 0
    for (const [headerVal, expectedDelay] of [
      ['3', 3000], ['120', 5000], [new Date(fixedNow + 4000).toUTCString(), 4000],
      [new Date(fixedNow + 90_000).toUTCString(), 5000], ['0', 0]
    ]) {
      let n = 0;
      const sleeps = [];
      await captureConsole(() =>
        withMockedGlobalFetch(async () => {
          n += 1;
          if (n === 1) return new Response('rate limited', { status: 429, headers: { 'Retry-After': headerVal } });
          return new Response(null, { status: 204 });
        }, () => handleScheduledOvernightTrigger(
          { scheduledTime: fixedNow }, { GITHUB_TOKEN: token }, {},
          { nowMs: fixedNow, sleepImpl: async (ms) => { sleeps.push(ms); } }
        ))
      );
      assert.deepEqual([n, sleeps], [2, [expectedDelay]], `Retry-After=${headerVal}`);
    }

    // (c) Transient network error -> retries once and succeeds
    let netN = 0;
    const netSleeps = [];
    const { value: netRes } = await captureConsole(() =>
      withMockedGlobalFetch(async () => {
        netN += 1;
        if (netN === 1) throw new Error('ECONNRESET talking to api.github.com');
        return new Response(null, { status: 204 });
      }, () => handleScheduledOvernightTrigger(
        { scheduledTime: fixedNow }, { GITHUB_TOKEN: token }, {},
        { nowMs: fixedNow, sleepImpl: async (ms) => { netSleeps.push(ms); } }
      ))
    );
    assert.deepEqual([netRes.ok, netN, netSleeps], [true, 2, [1000]]);

    // (d) Redirect error -> fails fast with 0 retries
    let redirN = 0;
    const redirSleeps = [];
    await captureConsole(() =>
      withMockedGlobalFetch(async () => {
        redirN += 1;
        throw new TypeError('fetch failed: unexpected redirect encountered');
      }, async () => {
        await assert.rejects(() => handleScheduledOvernightTrigger(
          { scheduledTime: fixedNow }, { GITHUB_TOKEN: token }, {},
          { nowMs: fixedNow, sleepImpl: async (ms) => { redirSleeps.push(ms); } }
        ), /network error after 1 attempt/i);
      })
    );
    assert.deepEqual([redirN, redirSleeps], [1, []]);

    // (e) Non-retryable 4xx -> fails immediately with 0 retries
    for (const status of [401, 403, 404, 422]) {
      let n = 0;
      const sleeps = [];
      await captureConsole(() =>
        withMockedGlobalFetch(async () => {
          n += 1;
          return new Response(JSON.stringify({ message: 'Forbidden' }), { status });
        }, async () => {
          await assert.rejects(() => handleScheduledOvernightTrigger(
            { scheduledTime: fixedNow }, { GITHUB_TOKEN: token }, {},
            { nowMs: fixedNow, sleepImpl: async (ms) => { sleeps.push(ms); } }
          ), new RegExp(`HTTP ${status} after 1 attempt`));
        })
      );
      assert.deepEqual([n, sleeps], [1, []], `HTTP ${status} must not retry`);
    }
  });

  it('5. bounds oversized error streams <= 4096 chars, cancels unread chunks, redacts all secrets, and throws on final non-2xx', async () => {
    const fixedNow = Date.UTC(2026, 3, 15, 1, 17, 0);
    const ghToken = 'ghp_SuperSecretPr38TokenAlpha9999';
    const ibKey = 'ibk_SuperSecretInstaboxKey8888';
    const machineSecret = 'm_super_secret_vm_identifier_7777';
    const env = {
      GITHUB_TOKEN: ghToken, INSTABOX_API_KEY: ibKey, INSTABOX_MACHINE_ID: machineSecret,
      API_SECRET_KEY: 'pae_origin_secret_6666', SHIELD_PIN: 'pin-secret-5555'
    };

    const dirtyChunk = `Upstream error Bearer ${ghToken} github_pat_extraLeak123 ${ibKey} ${machineSecret} password=pae_origin_secret_6666\r\n`;
    const bigChunks = [dirtyChunk, ...Array.from({ length: 40 }, () => 'Z'.repeat(1024))];
    let firstStream = null;
    let secondStream = null;
    let ghAttempts = 0;
    const sleeps = [];
    let thrownErr = null;

    const { errors } = await captureConsole(() =>
      withMockedGlobalFetch(async (url, init = {}) => {
        const u = String(url);
        if (u.includes('api.instabox.sh')) {
          if ((init.method || 'GET') === 'GET') return new Response(JSON.stringify({ state: 'running', runtime: { ready: true } }), { status: 200 });
          return new Response('{}', { status: 202 });
        }
        ghAttempts += 1;
        const streamPack = makeStreamingErrorResponse(bigChunks, 502);
        if (ghAttempts === 1) firstStream = streamPack;
        else secondStream = streamPack;
        return streamPack.response;
      }, async () => {
        try {
          await handleScheduledOvernightTrigger(
            { scheduledTime: fixedNow }, env, {},
            { nowMs: fixedNow, sleepImpl: async (ms) => { sleeps.push(ms); } }
          );
        } catch (err) {
          thrownErr = err;
        }
      })
    );

    assert.ok(thrownErr instanceof Error, 'Final non-2xx must throw Error so Cloudflare marks cron failed');
    assert.deepEqual([ghAttempts, sleeps], [2, [1000]]);
    assert.equal(firstStream.wasCancelled(), true);
    assert.equal(secondStream.wasCancelled(), true);
    assert.ok(secondStream.chunksPulled() <= 10, `Expected bounded stream read <= 4096 chars (pulled ${secondStream.chunksPulled()})`);
    assert.ok(thrownErr.message.length <= 650, `Thrown error message must stay bounded (len=${thrownErr.message.length})`);

    const allDiagnostics = [thrownErr.message, ...errors].join('\n');
    for (const secret of [ghToken, 'github_pat_extraLeak123', ibKey, machineSecret, env.API_SECRET_KEY, env.SHIELD_PIN]) {
      assert.equal(allDiagnostics.includes(secret), false, `Diagnostics leaked secret: ${secret}`);
    }
    assert.equal(errors.some((line) => line.includes('\r') || line.includes('\n')), false, 'Each console.error log must be single-line');
    const parsedErrLog = JSON.parse(errors.at(-1));
    assert.deepEqual([parsedErrLog.component, parsedErrLog.event, parsedErrLog.httpStatus, parsedErrLog.attempt], [
      'wake-shield:scheduled-cron', 'github_dispatch_failed', 502, 2
    ]);
  });

  it('6. redacts unconfigured JSON-quoted, single-quoted, compact, and truncated credential values in upstream error bodies', async () => {
    const fixedNow = Date.UTC(2026, 3, 15, 1, 17, 0);
    const minimalEnv = { GITHUB_TOKEN: 'ghp_onlyConfiguredTokenValue1234' };
    const unconfiguredSecrets = [
      'UNCONFIGURED_SECRET_XYZ', 'custom_tok_999', 'compact_api_456', 'unconf_origin_321',
      'unconf_ib_777', 'bare_json_tok_555', 'dXNlcjpwYXNz', 'SINGLE_QUOTED_SEC_123', 'TRUNCATED_UNCLOSED_PW_987'
    ];
    const payloads = [
      JSON.stringify({
        secret: 'UNCONFIGURED_SECRET_XYZ', github_token: 'custom_tok_999', api_key: 'compact_api_456',
        api_secret_key: 'unconf_origin_321', instabox_api_key: 'unconf_ib_777', token: 'bare_json_tok_555',
        authorization: 'Basic dXNlcjpwYXNz', note: 'keep_visible_context'
      }),
      "{'secret': 'SINGLE_QUOTED_SEC_123', \"password\": \"TRUNCATED_UNCLOSED_PW_987"
    ];

    for (const bodyText of payloads) {
      let thrownErr = null;
      const { errors } = await captureConsole(() =>
        withMockedGlobalFetch(async () => new Response(bodyText, { status: 400 }), async () => {
          try { await handleScheduledOvernightTrigger({ scheduledTime: fixedNow }, minimalEnv, {}, { nowMs: fixedNow }); }
          catch (err) { thrownErr = err; }
        })
      );
      assert.ok(thrownErr instanceof Error);
      const combined = [thrownErr.message, ...errors].join('\n');
      for (const s of unconfiguredSecrets) assert.equal(combined.includes(s), false, `Unconfigured secret leaked: ${s}`);
      if (bodyText.includes('keep_visible_context')) assert.ok(combined.includes('keep_visible_context'));
    }
  });
});
