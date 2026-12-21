/**
 * tests/instabox/free-tier-runtime-touch.test.mjs
 *
 * Behavioral regression suite locking the quarantined InstaBox Free-Tier runtime
 * auto-extension probe (`touchFreePlanRuntimeIfDue` in `scripts/instabox/lifecycle-probes.mjs`
 * and its integration inside `ensureInstaBoxMachineReady` in `scripts/instabox/lifecycle.mjs`):
 * - Issues strictly 1 GET `/v1/machines/{id}/files?path=/data/app` ONLY when
 *   `apiKey` is set AND `free === true && state === 'running' && 0 < maxRunMinutes < 480 && remainingMinutes <= 30`.
 * - Executes 0 HTTP calls when `free === false`, `remainingMinutes > 30`, `maxRunMinutes >= 480`,
 *   non-running state, missing `runStartedAt`, or missing `apiKey`.
 * - Strictly fail-open on HTTP 500 or network throw, redacting `apiKey` in warning logs,
 *   and never blocking `ensureInstaBoxMachineReady()`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { touchFreePlanRuntimeIfDue } from '../../scripts/instabox/lifecycle-probes.mjs';
import { ensureInstaBoxMachineReady } from '../../scripts/instabox/lifecycle.mjs';

const BASE_NOW_MS = Date.parse('2026-12-21T03:35:00.000Z');
const API_KEY = 'ib_secret_free_tier_key_999';
const MACHINE_ID = 'm_test_free_tier_01';

function okJson(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

describe('InstaBox Free-Tier Runtime Auto-Extension Guard (touchFreePlanRuntimeIfDue)', () => {
  it('1. skips with 0 HTTP calls when free===false, remainingMinutes>30, already extended (>=480m), non-running, or missing metadata/apiKey', async () => {
    const calls = [];
    const spyFetch = async (url, init) => {
      calls.push({ url: String(url), method: init?.method });
      return okJson({ entries: [] });
    };
    const silentLogger = { log() {}, warn() {} };

    const cases = [
      { label: 'no apiKey', opts: { apiKey: '', env: {}, free: true, state: 'running', maxRunMinutes: 120, runStartedAt: '2026-12-21T01:45:00.000Z' }, reason: 'no_api_key' },
      { label: 'free===false (paid plan)', opts: { apiKey: API_KEY, free: false, state: 'running', maxRunMinutes: 120, runStartedAt: '2026-12-21T01:45:00.000Z' }, reason: 'not_free_plan' },
      { label: 'free omitted', opts: { apiKey: API_KEY, state: 'running', maxRunMinutes: 120, runStartedAt: '2026-12-21T01:45:00.000Z' }, reason: 'not_free_plan' },
      { label: 'state !== running', opts: { apiKey: API_KEY, free: true, state: 'paused', maxRunMinutes: 120, runStartedAt: '2026-12-21T01:45:00.000Z' }, reason: 'not_running' },
      { label: 'already extended (480m)', opts: { apiKey: API_KEY, free: true, state: 'running', maxRunMinutes: 480, runStartedAt: '2026-12-21T01:45:00.000Z' }, reason: 'already_extended' },
      { label: 'invalid maxRunMinutes', opts: { apiKey: API_KEY, free: true, state: 'running', maxRunMinutes: 0, runStartedAt: '2026-12-21T01:45:00.000Z' }, reason: 'invalid_max_run_minutes' },
      { label: 'missing runStartedAt', opts: { apiKey: API_KEY, free: true, state: 'running', maxRunMinutes: 120, runStartedAt: '' }, reason: 'missing_run_started_at' },
      { label: 'remainingMinutes=31 (>30)', opts: { apiKey: API_KEY, free: true, state: 'running', maxRunMinutes: 120, runStartedAt: '2026-12-21T02:06:00.000Z' }, reason: 'not_due' }
    ];

    for (const c of cases) {
      const res = await touchFreePlanRuntimeIfDue({
        machineId: MACHINE_ID,
        apiBaseUrl: 'https://api.instabox.test/v1',
        nowMs: BASE_NOW_MS,
        fetchImpl: spyFetch,
        logger: silentLogger,
        ...c.opts
      });
      assert.equal(res.touched, false, `${c.label}: touched must be false`);
      assert.equal(res.skipped, true, `${c.label}: skipped must be true`);
      assert.equal(res.ok, true, `${c.label}: ok must be true`);
      assert.equal(res.reason, c.reason, `${c.label}: unexpected reason`);
    }
    assert.equal(calls.length, 0, 'Skipped guards must issue strictly 0 HTTP requests');
  });

  it('2. issues strictly 1 read-only GET /files?path=/data/app when remainingMinutes <= 30 (exact boundary 30.0m & 10.0m)', async () => {
    for (const [label, runStartedAt, expRem] of [
      ['exact 30m boundary', '2026-12-21T02:05:00.000Z', 30],
      ['10m remaining', '2026-12-21T01:45:00.000Z', 10]
    ]) {
      const calls = [];
      const res = await touchFreePlanRuntimeIfDue({
        apiKey: API_KEY,
        machineId: MACHINE_ID,
        apiBaseUrl: 'https://api.instabox.test/v1',
        meta: { free: true, state: 'running', maxRunMinutes: 120, runStartedAt },
        nowMs: BASE_NOW_MS,
        logger: { log() {}, warn() {} },
        fetchImpl: async (url, init) => {
          calls.push({ url: String(url), method: init?.method, auth: init?.headers?.Authorization });
          return okJson({ entries: ['package.json'] });
        }
      });
      assert.equal(res.touched, true, `${label}: must touch`);
      assert.equal(res.ok, true, `${label}: must report ok=true`);
      assert.equal(res.skipped, false);
      assert.equal(res.reason, 'touched');
      assert.equal(res.status, 200);
      assert.equal(Math.round(res.remainingMinutes), expRem);
      assert.equal(calls.length, 1, `${label}: strictly 1 HTTP call`);
      assert.equal(calls[0].method, 'GET');
      assert.equal(calls[0].url, `https://api.instabox.test/v1/machines/${MACHINE_ID}/files?path=/data/app`);
      assert.equal(calls[0].auth, `Bearer ${API_KEY}`);
    }
  });

  it('3. fails open on HTTP 500 and thrown network errors while redacting apiKey in warning logs', async () => {
    const warns = [];
    const logger = { log() {}, warn: (m) => warns.push(String(m)) };

    const res500 = await touchFreePlanRuntimeIfDue({
      apiKey: API_KEY,
      machineId: MACHINE_ID,
      apiBaseUrl: 'https://api.instabox.test/v1',
      free: true,
      state: 'running',
      maxRunMinutes: 120,
      runStartedAt: '2026-12-21T01:45:00.000Z',
      nowMs: BASE_NOW_MS,
      logger,
      fetchImpl: async () => okJson({ error: 'internal' }, 500)
    });
    assert.deepEqual([res500.touched, res500.ok, res500.skipped, res500.reason, res500.status], [true, false, false, 'probe_non_2xx', 500]);

    const resThrow = await touchFreePlanRuntimeIfDue({
      apiKey: API_KEY,
      machineId: MACHINE_ID,
      apiBaseUrl: 'https://api.instabox.test/v1',
      free: true,
      state: 'running',
      maxRunMinutes: 120,
      runStartedAt: '2026-12-21T01:45:00.000Z',
      nowMs: BASE_NOW_MS,
      logger,
      fetchImpl: async () => { throw new Error(`network down for ${API_KEY}`); }
    });
    assert.deepEqual([resThrow.touched, resThrow.ok, resThrow.skipped, resThrow.status], [true, false, false, 0]);
    assert.ok(['probe_non_2xx', 'probe_error'].includes(resThrow.reason));
    assert.equal(warns.join('\n').includes(API_KEY), false, 'Warning logs must redact INSTABOX_API_KEY');
  });

  it('4. ensureInstaBoxMachineReady() invokes touchFreePlanRuntimeIfDue fail-open only when free-tier remainingMinutes <= 30', async () => {
    const runLifecycle = async (machinePayload, touchFails = false) => {
      const seenUrls = [];
      const res = await ensureInstaBoxMachineReady({
        apiKey: API_KEY,
        machineId: MACHINE_ID,
        apiBaseUrl: 'https://api.instabox.test/v1',
        skipPgProbe: true,
        nowFn: () => BASE_NOW_MS,
        sleepFn: async () => {},
        logger: { log() {}, warn() {} },
        fetchImpl: async (url) => {
          const u = String(url);
          seenUrls.push(u);
          if (u.includes('/files?path=')) {
            if (touchFails) throw new Error('ECONNRESET');
            return okJson({ entries: [] });
          }
          return okJson(machinePayload);
        }
      });
      return { res, seenUrls };
    };

    const paid = await runLifecycle({ state: 'running', free: false, maxRunMinutes: 120, runStartedAt: '2026-12-21T01:45:00.000Z' });
    assert.equal(paid.res.finalState, 'running');
    assert.equal(paid.seenUrls.filter((u) => u.includes('/files?path=')).length, 0);

    const notDue = await runLifecycle({ state: 'running', free: true, maxRunMinutes: 120, runStartedAt: '2026-12-21T02:20:00.000Z' });
    assert.equal(notDue.res.finalState, 'running');
    assert.equal(notDue.seenUrls.filter((u) => u.includes('/files?path=')).length, 0);

    const dueFailOpen = await runLifecycle({ state: 'running', free: true, maxRunMinutes: 120, runStartedAt: '2026-12-21T01:45:00.000Z' }, true);
    assert.equal(dueFailOpen.res.finalState, 'running', 'Failed touch probe must never fail ensureInstaBoxMachineReady()');
    assert.equal(dueFailOpen.seenUrls.filter((u) => u.includes('/files?path=/data/app')).length, 1);
  });
});
