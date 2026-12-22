/**
 * tests/165-pr35-wake-shield-rate-limiter-and-templates.test.mjs
 *
 * PR #35 Worker 5 Offline Behavioral Suite (<= 490 NL, zero node:fs, zero public IPv4 dials):
 *   1. P2-32 (`workers/wake-shield/src/rate-limiter.mjs` + `index.mjs`):
 *      - Redacted structured `console.error` diagnostics on all 6 DO/KV catches & non-ok/malformed DO responses.
 *      - Zero secret / PIN / cookie / raw client-IP PII leakage in diagnostic logs.
 *      - Critical `:116` fallback fix: `checkPinRateLimit` ALWAYS merges DO/KV verdicts with
 *        `checkIsolatePinRateLimit` (strictest wins + partial DO flap count merge).
 *      - `recordPinFailure` always updates isolate fallback when DO fails (even if KV succeeds),
 *        while keeping isolate store clean when DO succeeds.
 *      - Fail-closed HTTP 503 (`RATE_LIMIT_UNAVAILABLE`) on `POST /api/shield-auth` when
 *        configured `SHIELD_RATE_LIMIT_DO` is unreachable without a working KV fallback.
 *      - `clearPinFailures` cleans isolate store and attempts DO + KV independently with clean logging.
 *   2. P3-05 (`workers/wake-shield/src/templates.mjs`):
 *      - `serializeSafeJsonForScript` escapes `<`, `>`, `&`, `\u2028`, and `\u2029`, matching
 *        `serializeSafeJsonForInlineScript` parity and keeping `renderWakingHtml` script-safe.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import wakeShieldWorker, {
  _resetWakeShieldState, ShieldRateLimiter, WAKE_SHIELD_REV_HEADER, WAKE_SHIELD_PROTOCOL_REV,
  serializeSafeJsonForScript as barrelSerializeSafeJson, renderWakingHtml
} from '../workers/wake-shield/src/index.mjs';
import {
  checkPinRateLimit, recordPinFailure, clearPinFailures, resetPinFailureStore
} from '../workers/wake-shield/src/rate-limiter.mjs';
import { serializeSafeJsonForScript } from '../workers/wake-shield/src/templates.mjs';
import { serializeSafeJsonForInlineScript } from '../src/ui/client-assets.mjs';
import { withMockedGlobalFetch } from './helpers/mock-harness.mjs';

const BASE_ENV = { SHIELD_PIN: 'pr35-shield-pin-8821', API_SECRET_KEY: 'pr35-origin-secret-9943' };

async function captureConsoleErrors(fn) {
  const orig = console.error;
  const raw = [];
  console.error = (...args) => {
    raw.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
  try {
    const result = await fn();
    return { result, raw, parsed: raw.map((line) => JSON.parse(line)) };
  } finally {
    console.error = orig;
  }
}

function makeMemoryStorage() {
  const map = new Map();
  return { get: async (k) => map.get(k), put: async (k, v) => { map.set(k, v); }, delete: async (k) => { map.delete(k); } };
}

function makeMemoryDo() {
  const instances = new Map();
  return {
    instances,
    binding: {
      idFromName: (name) => name,
      get: (id) => {
        if (!instances.has(id)) instances.set(id, new ShieldRateLimiter({ storage: makeMemoryStorage() }, {}));
        return instances.get(id);
      }
    }
  };
}

function makeThrowingDo(errFactory) {
  let calls = 0;
  return {
    getCalls: () => calls,
    binding: {
      idFromName: (name) => name,
      get: () => ({ fetch: async () => { calls += 1; throw (typeof errFactory === 'function' ? errFactory() : errFactory); } })
    }
  };
}

function makeStatusDo(status, bodyText = '{"error":"boom"}') {
  let cancelled = 0;
  return {
    getCancelled: () => cancelled,
    binding: {
      idFromName: (name) => name,
      get: () => ({
        fetch: async () => ({
          ok: status >= 200 && status < 300, status, bodyUsed: false,
          body: { cancel: async () => { cancelled += 1; } },
          json: async () => JSON.parse(bodyText)
        })
      })
    }
  };
}

function makeMemoryKv() {
  const map = new Map();
  return { map, binding: { get: async (k) => map.get(k) ?? null, put: async (k, v) => { map.set(k, v); }, delete: async (k) => { map.delete(k); } } };
}

function makeThrowingKv(errFactory) {
  const calls = { get: 0, put: 0, delete: 0 };
  const fail = () => { throw (typeof errFactory === 'function' ? errFactory() : errFactory); };
  return { calls, binding: { get: async () => { calls.get += 1; fail(); }, put: async () => { calls.put += 1; fail(); }, delete: async () => { calls.delete += 1; fail(); } } };
}

function postShieldAuth(ip, pin, env) {
  return wakeShieldWorker.fetch(
    new Request('https://app.hymum.com/api/shield-auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
      body: JSON.stringify({ pin })
    }),
    env, {}
  );
}

describe('165A. P2-32 — Wake-Shield Rate-Limiter Diagnostics, Fallback Integrity & Fail-Closed DO Outage', () => {
  it('1. logs redacted structured console.error diagnostics across all 6 DO/KV catches & non-ok/malformed DO responses with zero PII/secret leaks', async () => {
    resetPinFailureStore();
    const sensitiveTokens = [
      '198.51.100.77',
      '2001:db8:85a3::8a2e:370:7334',
      'tok_live_secret_9911',
      'ibk_instabox_secret_4422',
      'my-secret-pin-77',
      '1799999999.deadbeef0011',
      'pgpass99',
      'raw-secret-ip-header'
    ];
    const dirtyMessage = [
      'Timeout on key pin_fail:198.51.100.77 from 198.51.100.77\r\n',
      'Authorization: Bearer tok_live_secret_9911 ibk_instabox_secret_4422 ',
      'SHIELD_PIN=my-secret-pin-77 pae_shield_auth=1799999999.deadbeef0011 ',
      'postgres://admin:pgpass99@10.0.0.5:5432/pae'
    ].join('');
    const makeDirtyErr = (code) => Object.assign(new Error(dirtyMessage), { name: 'StorageTimeoutError', code });

    const brokenDo = makeThrowingDo(() => makeDirtyErr('DO_ETIMEDOUT'));
    const brokenKv = makeThrowingKv(() => makeDirtyErr('KV_ECONNREFUSED'));
    const brokenEnv = { SHIELD_RATE_LIMIT_DO: brokenDo.binding, SHIELD_RATE_LIMIT_KV: brokenKv.binding };
    const t0 = 1_770_000_000_000;

    // Exercise all 6 throw catches: check (do+kv), record (do+kv), clear (do+kv)
    const { raw, parsed } = await captureConsoleErrors(async () => {
      await checkPinRateLimit('198.51.100.77', t0, brokenEnv);
      await recordPinFailure('198.51.100.77', t0 + 1000, brokenEnv);
      await clearPinFailures('198.51.100.77', brokenEnv);
      // Also verify IPv6 masking, non-IP header masking, non-ok HTTP 503 DO, and malformed 200 DO JSON
      await checkPinRateLimit('2001:db8:85a3::8a2e:370:7334', t0 + 2000, { SHIELD_RATE_LIMIT_DO: makeStatusDo(503).binding });
      await checkPinRateLimit('raw-secret-ip-header', t0 + 3000, { SHIELD_RATE_LIMIT_DO: makeStatusDo(200, '{not-json').binding });
      await recordPinFailure('198.51.100.77', t0 + 4000, { SHIELD_RATE_LIMIT_DO: makeStatusDo(500).binding });
      await clearPinFailures('198.51.100.77', { SHIELD_RATE_LIMIT_DO: makeStatusDo(502).binding });
    });

    assert.equal(parsed.length, 10);
    assert.deepEqual(
      parsed.slice(0, 6).map((e) => `${e.backend}:${e.operation}:${e.errorCode}`),
      [
        'do:check:DO_ETIMEDOUT',
        'kv:check:KV_ECONNREFUSED',
        'do:record:DO_ETIMEDOUT',
        'kv:record:KV_ECONNREFUSED',
        'do:clear:DO_ETIMEDOUT',
        'kv:clear:KV_ECONNREFUSED'
      ]
    );
    assert.equal(parsed[0].ipKey, '198.51.x.x');
    assert.equal(parsed[0].errorName, 'StorageTimeoutError');
    assert.equal(parsed[0].component, 'wake-shield:rate-limiter');
    assert.equal(parsed[0].event, 'rate_limit_backend_error');
    assert.equal(parsed[6].ipKey, '2001:db8::masked');
    assert.deepEqual([parsed[6].httpStatus, parsed[6].errorCode], [503, 'HTTP_503']);
    assert.equal(parsed[7].ipKey, 'masked');
    assert.deepEqual([parsed[7].httpStatus, parsed[7].backend], [200, 'do']);
    assert.match(parsed[7].message, /malformed JSON/i);
    assert.deepEqual([parsed[8].operation, parsed[8].httpStatus], ['record', 500]);
    assert.deepEqual([parsed[9].operation, parsed[9].httpStatus], ['clear', 502]);

    const combinedLog = raw.join('\n');
    for (const secret of sensitiveTokens) {
      assert.equal(combinedLog.includes(secret), false, `Diagnostic log leaked sensitive value: ${secret}`);
    }
    assert.equal(raw.some((line) => line.includes('\r') || line.includes('\n')), false, 'Each structured log must be single-line JSON');

    // Healthy DO & KV emit zero console.error logs
    resetPinFailureStore();
    const healthyDo = makeMemoryDo();
    const healthyKv = makeMemoryKv();
    const { parsed: cleanLogs } = await captureConsoleErrors(async () => {
      await checkPinRateLimit('198.51.100.80', t0, { SHIELD_RATE_LIMIT_DO: healthyDo.binding });
      await recordPinFailure('198.51.100.80', t0, { SHIELD_RATE_LIMIT_DO: healthyDo.binding });
      await clearPinFailures('198.51.100.80', { SHIELD_RATE_LIMIT_DO: healthyDo.binding, SHIELD_RATE_LIMIT_KV: healthyKv.binding });
    });
    assert.equal(cleanLogs.length, 0);
    resetPinFailureStore();
  });

  it('2. falls back from DO to KV while keeping isolate in sync so subsequent DO recovery cannot forget lockouts', async () => {
    _resetWakeShieldState();
    const brokenDo = makeThrowingDo(() => Object.assign(new Error('DO overloaded'), { code: 'DO_OVERLOADED' }));
    const kv = makeMemoryKv();
    const env = { ...BASE_ENV, SHIELD_RATE_LIMIT_DO: brokenDo.binding, SHIELD_RATE_LIMIT_KV: kv.binding };
    const ip = '198.51.100.12';

    const { parsed: logs } = await captureConsoleErrors(async () => {
      for (let i = 0; i < 5; i++) {
        const res = await postShieldAuth(ip, 'wrong-pin', env);
        assert.equal(res.status, 401);
      }
      // 6th attempt while DO is still broken -> KV enforces 429
      const lockedViaKv = await postShieldAuth(ip, BASE_ENV.SHIELD_PIN, env);
      assert.equal(lockedViaKv.status, 429);
      assert.equal((await lockedViaKv.json()).error, 'TOO_MANY_ATTEMPTS');
      assert.ok(Number(lockedViaKv.headers.get('Retry-After')) >= 1);

      // DO recovers fresh/empty (0 failures stored in DO) -> isolate floor STILL enforces 429!
      const freshDo = makeMemoryDo();
      const recoveredEnv = { ...BASE_ENV, SHIELD_RATE_LIMIT_DO: freshDo.binding, SHIELD_RATE_LIMIT_KV: kv.binding };
      const stillLockedAfterDoRecovery = await postShieldAuth(ip, BASE_ENV.SHIELD_PIN, recoveredEnv);
      assert.equal(stillLockedAfterDoRecovery.status, 429);
      assert.equal((await stillLockedAfterDoRecovery.json()).error, 'TOO_MANY_ATTEMPTS');

      // After clearPinFailures, valid PIN succeeds with 200 + Set-Cookie
      await clearPinFailures(ip, recoveredEnv);
      const unlocked = await postShieldAuth(ip, BASE_ENV.SHIELD_PIN, recoveredEnv);
      assert.equal(unlocked.status, 200);
      assert.match(unlocked.headers.get('Set-Cookie') || '', /^pae_shield_auth=/);
    });

    assert.ok(kv.map.size === 0, 'clearPinFailures must remove KV key');
    assert.ok(logs.some((e) => e.backend === 'do' && e.operation === 'check' && e.fallback === 'kv'));
    assert.ok(logs.some((e) => e.backend === 'do' && e.operation === 'record' && e.fallback === 'kv+isolate'));
    _resetWakeShieldState();
  });

  it('3. fixes critical :116 fallback bug: isolate lockouts override null KV, stale empty DO, and partial DO flaps', async () => {
    resetPinFailureStore();
    const t0 = Date.now() - 10_000;
    const ip = '198.51.100.116';
    const brokenEnv = {
      SHIELD_RATE_LIMIT_DO: makeThrowingDo(() => new Error('DO down')).binding,
      SHIELD_RATE_LIMIT_KV: makeThrowingKv(() => new Error('KV down')).binding
    };

    // (a) 5 recordPinFailure calls fail on DO+KV -> isolate store captures all 5
    await captureConsoleErrors(async () => {
      for (let i = 0; i < 5; i++) {
        await recordPinFailure(ip, t0 + (i * 1000), brokenEnv);
      }
    });

    // (b) KV recovers and returns null (no DO) -> checkPinRateLimit MUST STILL return limited: true!
    const emptyKv = makeMemoryKv();
    const checkWithNullKv = await checkPinRateLimit(ip, t0 + 6000, { SHIELD_RATE_LIMIT_KV: emptyKv.binding });
    assert.deepEqual([checkWithNullKv.limited, checkWithNullKv.serviceUnavailable], [true, false]);
    assert.ok(checkWithNullKv.retryAfterSec >= 590);

    // (c) DO fails -> KV returns null -> MUST STILL return limited: true (degraded: true)!
    const { result: checkDoFailNullKv } = await captureConsoleErrors(() =>
      checkPinRateLimit(ip, t0 + 6000, {
        SHIELD_RATE_LIMIT_DO: makeThrowingDo(() => new Error('DO down')).binding,
        SHIELD_RATE_LIMIT_KV: emptyKv.binding
      })
    );
    assert.deepEqual([checkDoFailNullKv.limited, checkDoFailNullKv.degraded, checkDoFailNullKv.serviceUnavailable], [true, true, false]);

    // (d) DO recovers empty ({ limited: false, count: 0 }) -> MUST STILL return limited: true!
    const freshDo = makeMemoryDo();
    const checkWithEmptyDo = await checkPinRateLimit(ip, t0 + 6000, { SHIELD_RATE_LIMIT_DO: freshDo.binding });
    assert.deepEqual([checkWithEmptyDo.limited, checkWithEmptyDo.serviceUnavailable], [true, false]);

    // End-to-end /api/shield-auth with empty KV returns 429 even for valid PIN
    const e2eLocked = await postShieldAuth(ip, BASE_ENV.SHIELD_PIN, { ...BASE_ENV, SHIELD_RATE_LIMIT_KV: emptyKv.binding });
    assert.equal(e2eLocked.status, 429);

    // (e) Partial DO flap: 2 failures stored in DO, then DO fails for 3 failures (-> isolate), then DO recovers
    resetPinFailureStore();
    const flapIp = '198.51.100.117';
    const flapDo = makeMemoryDo();
    await recordPinFailure(flapIp, t0, { SHIELD_RATE_LIMIT_DO: flapDo.binding });
    await recordPinFailure(flapIp, t0 + 1000, { SHIELD_RATE_LIMIT_DO: flapDo.binding });
    await captureConsoleErrors(async () => {
      for (let i = 2; i < 5; i++) {
        await recordPinFailure(flapIp, t0 + (i * 1000), { SHIELD_RATE_LIMIT_DO: makeThrowingDo(() => new Error('flap')).binding });
      }
    });
    const mergedFlap = await checkPinRateLimit(flapIp, t0 + 6000, { SHIELD_RATE_LIMIT_DO: flapDo.binding });
    assert.deepEqual([mergedFlap.limited, mergedFlap.serviceUnavailable], [true, false]);
    assert.ok(mergedFlap.retryAfterSec >= 590);

    // (f) Healthy DO records stay isolated from pinFailureStore so direct DO /reset unlocks cleanly
    resetPinFailureStore();
    const cleanIp = '198.51.100.118';
    const cleanDo = makeMemoryDo();
    for (let i = 0; i < 5; i++) {
      await recordPinFailure(cleanIp, t0 + (i * 1000), { SHIELD_RATE_LIMIT_DO: cleanDo.binding });
    }
    assert.equal((await checkPinRateLimit(cleanIp, t0 + 6000, { SHIELD_RATE_LIMIT_DO: cleanDo.binding })).limited, true);
    await cleanDo.instances.get(cleanIp).fetch(new Request('https://rate-limit.internal/reset', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ipKey: cleanIp })
    }));
    assert.equal((await checkPinRateLimit(cleanIp, t0 + 7000, { SHIELD_RATE_LIMIT_DO: cleanDo.binding })).limited, false);
    resetPinFailureStore();
  });

  it('4. fails closed with HTTP 503 when configured DO is unreachable without KV fallback, keeps 429 on isolate lockout & degrades KV-only to isolate', async () => {
    _resetWakeShieldState();
    const t0 = 1_770_020_000_000;
    const freshIp = '203.0.113.40';
    const doOnlyBrokenEnv = {
      ...BASE_ENV,
      SHIELD_RATE_LIMIT_DO: makeThrowingDo(() => Object.assign(new Error('DO unreachable'), { code: 'DO_UNREACHABLE' })).binding
    };

    // (a) Configured DO unreachable (no KV) -> fail closed with serviceUnavailable: true & HTTP 503
    const { result: directCheck, parsed: doLogs } = await captureConsoleErrors(() =>
      checkPinRateLimit(freshIp, t0, doOnlyBrokenEnv)
    );
    assert.deepEqual(directCheck, { limited: true, retryAfterSec: 30, degraded: true, serviceUnavailable: true });
    assert.equal(doLogs[0].fallback, 'fail_closed');

    const { result: res503 } = await captureConsoleErrors(() => postShieldAuth(freshIp, BASE_ENV.SHIELD_PIN, doOnlyBrokenEnv));
    assert.equal(res503.status, 503);
    assert.equal(res503.headers.get('Retry-After'), '30');
    assert.equal(res503.headers.get('Set-Cookie'), null);
    assert.equal(res503.headers.get('X-Frame-Options'), 'DENY');
    assert.equal(res503.headers.get(WAKE_SHIELD_REV_HEADER), WAKE_SHIELD_PROTOCOL_REV);
    const body503 = await res503.json();
    assert.deepEqual([body503.success, body503.error, body503.retryAfter], [false, 'RATE_LIMIT_UNAVAILABLE', 30]);

    // (b) Configured DO + KV BOTH unreachable on fresh IP -> logs both errors and still fails closed with HTTP 503
    const bothBrokenEnv = {
      ...BASE_ENV,
      SHIELD_RATE_LIMIT_DO: makeThrowingDo(() => new Error('DO down')).binding,
      SHIELD_RATE_LIMIT_KV: makeThrowingKv(() => new Error('KV down')).binding
    };
    const { result: bothRes, parsed: bothLogs } = await captureConsoleErrors(() =>
      postShieldAuth('203.0.113.41', BASE_ENV.SHIELD_PIN, bothBrokenEnv)
    );
    assert.equal(bothRes.status, 503);
    assert.equal((await bothRes.json()).error, 'RATE_LIMIT_UNAVAILABLE');
    assert.deepEqual(bothLogs.map((l) => `${l.backend}:${l.operation}`), ['do:check', 'kv:check']);

    // (c) DO+KV fail on check when IP is ALREADY locked out in isolate store -> returns 429 TOO_MANY_ATTEMPTS
    const lockedIp = '203.0.113.42';
    await captureConsoleErrors(async () => {
      for (let i = 0; i < 5; i++) {
        await recordPinFailure(lockedIp, Date.now(), bothBrokenEnv);
      }
    });
    const { result: lockedRes } = await captureConsoleErrors(() =>
      postShieldAuth(lockedIp, BASE_ENV.SHIELD_PIN, bothBrokenEnv)
    );
    assert.equal(lockedRes.status, 429);
    assert.equal((await lockedRes.json()).error, 'TOO_MANY_ATTEMPTS');

    // (d) KV-only configured (no DO) and KV fails -> falls back to isolate store (5x 401, then 429)
    const kvOnlyIp = '203.0.113.43';
    const kvOnlyBrokenEnv = { ...BASE_ENV, SHIELD_RATE_LIMIT_KV: makeThrowingKv(() => new Error('KV read fail')).binding };
    await captureConsoleErrors(async () => {
      for (let i = 0; i < 5; i++) {
        const r = await postShieldAuth(kvOnlyIp, 'bad-pin', kvOnlyBrokenEnv);
        assert.equal(r.status, 401);
      }
      const r6 = await postShieldAuth(kvOnlyIp, BASE_ENV.SHIELD_PIN, kvOnlyBrokenEnv);
      assert.equal(r6.status, 429);
    });

    // (e) Authenticated origin traffic with x-api-key stays unaffected when DO is unreachable
    await withMockedGlobalFetch(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      async () => {
        const apiRes = await wakeShieldWorker.fetch(
          new Request('https://app.hymum.com/api/overview', { headers: { 'x-api-key': BASE_ENV.API_SECRET_KEY } }),
          doOnlyBrokenEnv,
          {}
        );
        assert.equal(apiRes.status, 200);
      }
    );
    _resetWakeShieldState();
  });

  it('5. clearPinFailures clears isolate store and attempts both DO reset & KV delete independently even when both fail', async () => {
    resetPinFailureStore();
    const ip = '192.0.2.55';
    const now = 1_770_030_000_000;
    for (let i = 0; i < 5; i++) {
      await recordPinFailure(ip, now + i, null);
    }
    assert.equal((await checkPinRateLimit(ip, now + 100, null)).limited, true);

    const brokenDo = makeThrowingDo(() => new Error('DO reset timeout'));
    const brokenKv = makeThrowingKv(() => new Error('KV delete timeout'));
    const { parsed } = await captureConsoleErrors(() =>
      clearPinFailures(ip, { SHIELD_RATE_LIMIT_DO: brokenDo.binding, SHIELD_RATE_LIMIT_KV: brokenKv.binding })
    );

    assert.equal(brokenDo.getCalls(), 1);
    assert.equal(brokenKv.calls.delete, 1);
    assert.deepEqual(parsed.map((e) => `${e.backend}:${e.operation}`), ['do:clear', 'kv:clear']);
    assert.equal((await checkPinRateLimit(ip, now + 200, null)).limited, false);
    resetPinFailureStore();
  });
});

describe('165B. P3-05 — serializeSafeJsonForScript U+2028/U+2029 Escaping & Inline Script Parity', () => {
  it('escapes <, >, &, U+2028, and U+2029 with exact client-assets parity and compiles safely in renderWakingHtml', () => {
    assert.equal(barrelSerializeSafeJson, serializeSafeJsonForScript);

    const hostile = {
      state: 'resuming\u2028line-break',
      phase: 'booting\u2029</script><script>alert(1)&</script>',
      errorCode: 'err<!--x-->\u2028\u2029&>'
    };
    const serialized = serializeSafeJsonForScript(hostile);

    assert.equal(serialized.includes('<'), false);
    assert.equal(serialized.includes('>'), false);
    assert.equal(serialized.includes('&'), false);
    assert.equal(serialized.includes('\u2028'), false);
    assert.equal(serialized.includes('\u2029'), false);
    assert.ok(serialized.includes('\\u003c'));
    assert.ok(serialized.includes('\\u003e'));
    assert.ok(serialized.includes('\\u0026'));
    assert.ok(serialized.includes('\\u2028'));
    assert.ok(serialized.includes('\\u2029'));
    assert.deepEqual(JSON.parse(serialized), hostile);
    assert.equal(serialized, serializeSafeJsonForInlineScript(hostile));

    // Edge inputs: undefined, null, primitives
    assert.equal(serializeSafeJsonForScript(undefined), 'null');
    assert.equal(serializeSafeJsonForScript(null), 'null');
    assert.equal(serializeSafeJsonForScript('a\u2028b\u2029c'), '"a\\u2028b\\u2029c"');

    // Embedded inside renderWakingHtml: zero raw U+2028/U+2029 and inline script compiles cleanly
    const html = renderWakingHtml(hostile);
    assert.equal(html.includes('\u2028'), false);
    assert.equal(html.includes('\u2029'), false);
    assert.equal(html.includes('</script><script>'), false);
    const scripts = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || [];
    assert.equal(scripts.length, 1);
    const inlineCode = scripts[0].replace(/^<script\b[^>]*>/i, '').replace(/<\/script>$/i, '');
    new vm.Script(inlineCode, { filename: 'waking-inline-p35.js' });
  });
});
