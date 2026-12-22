/**
 * scripts/lib/db-tunnel-lease-renewer.mjs
 *
 * 30-minute background InstaBox activity-lease renewal controller for the detached
 * `setup-db-bridge` WS tunnel daemon (0 third-party deps, 0 AST imports into `scripts/instabox/`).
 *
 * Invokes canonical `scripts/instabox/cli.mjs acquire-lease --lease-id=... --json`
 * (SSOT `scripts/instabox/lease.mjs`) via a file-existence-gated child subprocess with:
 * - In-flight overlap prevention and bounded transient retry/backoff
 * - Secret-redacted warnings that never disrupt the active PostgreSQL WebSocket tunnel
 * - `.unref()` timer hygiene and instant `AbortController` + `clearInterval` teardown on shutdown
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { assertSafeAuthenticatedUrl } from '../../src/lib/safe-callback-url.mjs';
import { redactTunnelSecrets } from './db-ws-tunnel-client.mjs';
import {
  DEFAULT_LEASE_RENEW_INTERVAL_MS,
  DEFAULT_LEASE_TTL_SECONDS,
  DEFAULT_LEASE_RENEW_TIMEOUT_MS,
  DEFAULT_LEASE_RENEW_MAX_RETRIES,
  DEFAULT_LEASE_RENEW_RETRY_DELAY_MS,
  DEFAULT_LEASE_RENEW_MAX_RETRY_DELAY_MS,
  resolveClampedInt,
  clampLeaseTtlSec,
  resolveCapsuleCliPath,
  buildCapsuleChildEnv,
  readLeaseHandoffFile
} from './db-tunnel-env-allowlist.mjs';

function redactLeaseLogText(rawText, extraSecrets = []) {
  let out = String(rawText ?? '');
  if (!out) return '';
  if (Array.isArray(extraSecrets)) {
    for (const rawSecret of extraSecrets) {
      const secret = String(rawSecret ?? '').trim();
      if (secret.length < 6) continue;
      out = out.split(secret).join('[REDACTED_SECRET]');
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret && encoded.length >= 6) out = out.split(encoded).join('[REDACTED_SECRET]');
    }
  }
  return redactTunnelSecrets(out);
}

function parseJsonStdout(rawStdout) {
  const text = String(rawStdout || '').trim();
  if (!text) return null;
  try { return JSON.parse(text); } catch (_) {}
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith('{') && lines[i].endsWith('}')) {
      try { return JSON.parse(lines[i]); } catch (_) {}
    }
  }
  return null;
}

function isRetryableStatus(httpStatus, exitCode = 0) {
  const s = Number(httpStatus || 0);
  return exitCode === 124 || s === 0 || s === 408 || s === 409 || s === 429 || s >= 500;
}

function isRetryableOutcome(res) {
  if (!res || res.aborted || res.skipped) return false;
  return typeof res.retryable === 'boolean' ? res.retryable : isRetryableStatus(res.httpStatus, res.exitCode);
}

async function sleepWithAbort(delayMs, signal, customSleepFn = null) {
  if (delayMs <= 0) return !signal?.aborted;
  if (signal?.aborted) return false;
  if (typeof customSleepFn === 'function') {
    let onAbort = null;
    try {
      const sleepPromise = Promise.resolve(customSleepFn(delayMs, signal));
      if (!signal || typeof signal.addEventListener !== 'function') { await sleepPromise; return !signal?.aborted; }
      const abortPromise = new Promise((resolve) => { onAbort = () => resolve('aborted'); signal.addEventListener('abort', onAbort, { once: true }); });
      const outcome = await Promise.race([sleepPromise.then(() => 'slept'), abortPromise]);
      if (outcome === 'aborted') { sleepPromise.catch(() => {}); return false; }
      return !signal.aborted;
    } finally {
      if (signal && onAbort && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
    }
  }
  return await new Promise((resolve) => {
    let settled = false;
    let timer = null;
    function onAbort() { done(false); }
    function done(ok) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
      resolve(ok);
    }
    if (signal && typeof signal.addEventListener === 'function') {
      if (signal.aborted) return done(false);
      signal.addEventListener('abort', onAbort, { once: true });
    }
    timer = setTimeout(() => done(!signal?.aborted), delayMs);
    timer.unref?.();
  });
}

async function renewLeaseViaCapsuleSubprocess({
  leaseId, machineId, ttlSeconds, apiKey, apiBaseUrl = '', capsuleCliPath = undefined,
  includeTestHarness = false, baseEnv = {}, timeoutMs = DEFAULT_LEASE_RENEW_TIMEOUT_MS,
  signal = null, spawnFn = spawn, extraSecrets = []
}) {
  if (signal?.aborted) return { ok: false, active: false, aborted: true, httpStatus: 0, retryable: false, error: 'aborted' };
  const cliPath = capsuleCliPath ? path.resolve(String(capsuleCliPath)) : resolveCapsuleCliPath(import.meta.url);
  if (!fs.existsSync(cliPath)) return { ok: false, active: false, skipped: true, reason: 'capsule_cli_absent', httpStatus: 0, retryable: false };

  const childEnv = buildCapsuleChildEnv(baseEnv, { subcommand: 'acquire-lease', apiKey, machineId, apiBaseUrl, includeTestHarness });
  const args = [cliPath, 'acquire-lease', `--lease-id=${leaseId}`, `--ttl-seconds=${clampLeaseTtlSec(ttlSeconds)}`, '--json'];

  return await new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let stdoutBuf = '';
    let stderrBuf = '';
    let cp = null;
    function onAbort() {
      try { cp?.kill?.('SIGTERM'); } catch (_) {}
      finish({ ok: false, active: false, aborted: true, httpStatus: 0, retryable: false, error: 'aborted' });
    }
    function finish(out) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
      resolve(out);
    }

    try {
      cp = spawnFn(process.execPath, args, { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      return finish({ ok: false, active: false, httpStatus: 0, retryable: true, error: redactLeaseLogText(err?.message || String(err), extraSecrets) });
    }
    if (!cp || typeof cp.once !== 'function') return finish({ ok: false, active: false, httpStatus: 0, retryable: true, error: 'invalid_capsule_child' });
    if (signal && typeof signal.addEventListener === 'function') {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const safeTimeout = Math.max(100, Number(timeoutMs) || DEFAULT_LEASE_RENEW_TIMEOUT_MS);
    timer = setTimeout(() => {
      try { cp.kill?.('SIGTERM'); } catch (_) {}
      finish({ ok: false, active: false, httpStatus: 0, exitCode: 124, retryable: true, error: `renewal timed out after ${safeTimeout}ms` });
    }, safeTimeout);
    timer.unref?.();

    cp.stdout?.on('data', (c) => { stdoutBuf = `${stdoutBuf}${c.toString('utf8')}`.slice(-65_536); });
    cp.stderr?.on('data', (c) => { stderrBuf = `${stderrBuf}${c.toString('utf8')}`.slice(-8_192); });
    cp.once('error', (err) => {
      finish({ ok: false, active: false, httpStatus: 0, retryable: true, error: redactLeaseLogText(err?.message || String(err), extraSecrets) });
    });
    const onDone = (code) => {
      const exitCode = typeof code === 'number' ? code : 1;
      const parsed = parseJsonStdout(stdoutBuf);
      if (exitCode === 0 && parsed && parsed.active === true && typeof parsed.leaseId === 'string' && parsed.leaseId.trim()) {
        return finish({
          ok: true, active: true, leaseId: parsed.leaseId.trim(),
          ttlSeconds: clampLeaseTtlSec(parsed.ttlSeconds ?? ttlSeconds),
          httpStatus: Number(parsed.httpStatus || 200), retryable: false, error: null
        });
      }
      const httpStatus = Number(parsed?.httpStatus || 0);
      const retryAfterSec = Number(parsed?.retryAfterSeconds);
      const rawErr = parsed?.leaseError || parsed?.error || stderrBuf.trim() || `exit_${exitCode}`;
      finish({
        ok: false, active: false, leaseId: null, ttlSeconds: clampLeaseTtlSec(ttlSeconds),
        httpStatus, exitCode,
        ...(Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? { retryAfterSeconds: retryAfterSec } : {}),
        retryable: isRetryableStatus(httpStatus, exitCode),
        error: redactLeaseLogText(rawErr, extraSecrets)
      });
    };
    if (cp.stdout || cp.stderr) cp.once('close', onDone);
    else { cp.once('close', onDone); cp.once('exit', onDone); }
  });
}

/**
 * Arms the periodic background InstaBox activity-lease renewal loop inside the DB tunnel daemon.
 */
export function startDaemonLeaseRenewal({
  apiKey = '', machineId = '', leaseId = '', leaseStateFile = '', apiBaseUrl = '',
  ttlSeconds = DEFAULT_LEASE_TTL_SECONDS, intervalMs = DEFAULT_LEASE_RENEW_INTERVAL_MS,
  maxRetries = DEFAULT_LEASE_RENEW_MAX_RETRIES, retryBaseDelayMs = DEFAULT_LEASE_RENEW_RETRY_DELAY_MS,
  maxRetryDelayMs = DEFAULT_LEASE_RENEW_MAX_RETRY_DELAY_MS, timeoutMs = DEFAULT_LEASE_RENEW_TIMEOUT_MS,
  capsuleCliPath = undefined, includeTestHarness = false, baseEnv = {}, extraSecrets = [],
  autoStart = true, renewFn = null, spawnFn = spawn, setIntervalFn = setInterval,
  clearIntervalFn = clearInterval, sleepFn = null, nowFn = Date.now, logger = console
} = {}) {
  let heldApiKey = String(apiKey || '').trim();
  let latchedMachineId = String(machineId || '').trim();
  let latchedLeaseId = String(leaseId || '').trim();
  let latchedTtlSeconds = clampLeaseTtlSec(ttlSeconds, DEFAULT_LEASE_TTL_SECONDS);
  const cleanLeaseFile = String(leaseStateFile || '').trim();
  const cleanApiBaseUrl = String(apiBaseUrl || '').trim();
  const secretsList = [heldApiKey, ...(Array.isArray(extraSecrets) ? extraSecrets : [])];
  const redact = (txt) => redactLeaseLogText(txt, secretsList);

  if (!heldApiKey || !latchedMachineId || (!latchedLeaseId && !cleanLeaseFile)) return null;
  if (cleanApiBaseUrl) {
    try {
      assertSafeAuthenticatedUrl(cleanApiBaseUrl, { allowWs: false, label: 'INSTABOX_API_BASE_URL' });
    } catch (err) {
      logger?.warn?.(`[db-ws-tunnel:lease] Disabling lease renewal due to unsafe API URL (tunnel unaffected): ${redact(err?.message || String(err))}`);
      return null;
    }
  }

  const effIntervalMs = resolveClampedInt(intervalMs, DEFAULT_LEASE_RENEW_INTERVAL_MS, { min: 1 });
  const effMaxRetries = resolveClampedInt(maxRetries, DEFAULT_LEASE_RENEW_MAX_RETRIES, { min: 0, max: 5 });
  const effRetryBaseMs = resolveClampedInt(retryBaseDelayMs, DEFAULT_LEASE_RENEW_RETRY_DELAY_MS, { min: 0, max: 300_000 });
  const effMaxRetryMs = resolveClampedInt(maxRetryDelayMs, DEFAULT_LEASE_RENEW_MAX_RETRY_DELAY_MS, { min: 0, max: 300_000 });
  const effTimeoutMs = resolveClampedInt(timeoutMs, DEFAULT_LEASE_RENEW_TIMEOUT_MS, { min: 100, max: 120_000 });
  const effectiveRenew = typeof renewFn === 'function'
    ? renewFn
    : (req) => renewLeaseViaCapsuleSubprocess({ ...req, includeTestHarness, baseEnv, spawnFn, extraSecrets: secretsList });

  let stopped = false;
  let inFlight = false;
  let timer = null;
  let activeAbortCtrl = null;
  const stats = { ticks: 0, skippedOverlaps: 0, attempts: 0, successes: 0, failures: 0, consecutiveFailures: 0, lastRenewedAt: null, lastError: null };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== null) { clearIntervalFn(timer); timer = null; }
    if (activeAbortCtrl && !activeAbortCtrl.signal.aborted) {
      try { activeAbortCtrl.abort(new Error('Lease renewal stopped')); } catch (_) {}
    }
    activeAbortCtrl = null;
    heldApiKey = '';
  };

  const runTick = async () => {
    if (stopped) return { ok: false, skipped: true, reason: 'stopped' };
    if (inFlight) { stats.skippedOverlaps += 1; return { ok: false, skipped: true, reason: 'in_flight' }; }

    if (!latchedLeaseId && cleanLeaseFile) {
      const handoff = readLeaseHandoffFile(cleanLeaseFile);
      if (handoff.status === 'missing') return { ok: false, skipped: true, reason: 'pending_activation' };
      if (handoff.status === 'inactive') {
        logger?.log?.('[db-ws-tunnel:lease] Activity lease not active (fail-open); disarming background renewal.');
        stop();
        return { ok: false, skipped: true, reason: 'inactive' };
      }
      if (handoff.status === 'error') {
        logger?.warn?.(`[db-ws-tunnel:lease] Could not read lease handoff file (${redact(handoff.error)}); will retry next tick.`);
        return { ok: false, skipped: true, reason: 'handoff_error' };
      }
      latchedLeaseId = handoff.leaseId;
      if (handoff.machineId) latchedMachineId = handoff.machineId;
      if (handoff.ttlSeconds) latchedTtlSeconds = clampLeaseTtlSec(handoff.ttlSeconds, latchedTtlSeconds);
    }
    if (!latchedLeaseId || !latchedMachineId || !heldApiKey) return { ok: false, skipped: true, reason: 'not_configured' };

    inFlight = true;
    stats.ticks += 1;
    const tickAbortCtrl = new AbortController();
    activeAbortCtrl = tickAbortCtrl;
    try {
      let lastOutcome = null;
      for (let attempt = 0; attempt <= effMaxRetries; attempt++) {
        if (stopped || tickAbortCtrl.signal.aborted) return { ok: false, aborted: true, reason: 'aborted' };
        stats.attempts += 1;
        let res;
        try {
          res = await effectiveRenew({
            leaseId: latchedLeaseId, machineId: latchedMachineId, ttlSeconds: latchedTtlSeconds,
            apiKey: heldApiKey, apiBaseUrl: cleanApiBaseUrl, capsuleCliPath, timeoutMs: effTimeoutMs, signal: tickAbortCtrl.signal
          });
        } catch (err) {
          res = { ok: false, active: false, httpStatus: 0, retryable: true, error: redact(err?.message || String(err)) };
        }
        if (stopped || tickAbortCtrl.signal.aborted || res?.aborted) return { ok: false, aborted: true, reason: 'aborted' };

        if (res && res.active === true) {
          const renewedId = String(res.leaseId || latchedLeaseId).trim() || latchedLeaseId;
          const renewedTtl = clampLeaseTtlSec(res.ttlSeconds ?? latchedTtlSeconds, latchedTtlSeconds);
          stats.successes += 1;
          stats.consecutiveFailures = 0;
          stats.lastRenewedAt = nowFn();
          stats.lastError = null;
          logger?.log?.(`[db-ws-tunnel:lease] Renewed InstaBox activity lease (machine=${latchedMachineId}, leaseId=${renewedId}, ttl=${renewedTtl}s, attempt=${attempt + 1}).`);
          return { ok: true, active: true, leaseId: renewedId, ttlSeconds: renewedTtl, attempts: attempt + 1 };
        }
        if (res?.skipped && res?.reason === 'capsule_cli_absent') {
          logger?.warn?.('[db-ws-tunnel:lease] Capsule CLI absent on disk; disarming background lease renewal (tunnel unaffected).');
          stop();
          return { ok: false, skipped: true, reason: 'capsule_cli_absent' };
        }

        const status = Number(res?.httpStatus || 0);
        const safeErr = redact(res?.error || res?.leaseError || (status ? `HTTP ${status}` : 'renewal_failed'));
        lastOutcome = { ok: false, active: false, httpStatus: status, error: safeErr, attempts: attempt + 1 };
        if (!isRetryableOutcome(res) || attempt >= effMaxRetries) break;

        const retryAfterMs = Number.isFinite(Number(res?.retryAfterSeconds)) && Number(res.retryAfterSeconds) > 0
          ? Math.min(effMaxRetryMs, Math.ceil(Number(res.retryAfterSeconds) * 1000))
          : null;
        const delayMs = retryAfterMs !== null ? retryAfterMs : Math.min(effMaxRetryMs, effRetryBaseMs * (2 ** attempt));
        logger?.warn?.(`[db-ws-tunnel:lease] Transient lease renewal failure (machine=${latchedMachineId}, leaseId=${latchedLeaseId}, http=${status}, attempt=${attempt + 1}/${effMaxRetries + 1}): ${safeErr} — retrying in ${delayMs}ms (tunnel unaffected).`);
        const slept = await sleepWithAbort(delayMs, tickAbortCtrl.signal, sleepFn);
        if (!slept || stopped || tickAbortCtrl.signal.aborted) return { ok: false, aborted: true, reason: 'aborted' };
      }

      stats.failures += 1;
      stats.consecutiveFailures += 1;
      stats.lastError = lastOutcome?.error || 'renewal_failed';
      logger?.warn?.(`[db-ws-tunnel:lease] Activity lease renewal failed after ${lastOutcome?.attempts || 1} attempt(s) (machine=${latchedMachineId}, leaseId=${latchedLeaseId}, http=${lastOutcome?.httpStatus ?? 0}, consecutiveFailures=${stats.consecutiveFailures}): ${stats.lastError} — active DB tunnel unaffected.`);
      return lastOutcome || { ok: false, active: false, httpStatus: 0, error: 'renewal_failed' };
    } finally {
      if (activeAbortCtrl === tickAbortCtrl) activeAbortCtrl = null;
      inFlight = false;
    }
  };

  const controller = {
    intervalMs: effIntervalMs,
    get ttlSeconds() { return latchedTtlSeconds; },
    get leaseId() { return latchedLeaseId || null; },
    get isStopped() { return stopped; },
    get isInFlight() { return inFlight; },
    getStats: () => ({ ...stats }),
    runTick,
    stop
  };

  if (autoStart) {
    timer = setIntervalFn(() => {
      runTick().catch((err) => {
        logger?.warn?.(`[db-ws-tunnel:lease] Unexpected renewal tick error (tunnel unaffected): ${redact(err?.message || String(err))}`);
      });
    }, effIntervalMs);
    timer?.unref?.();
    logger?.log?.(
      `[db-ws-tunnel:lease] Armed background InstaBox activity-lease renewal ` +
      `(machine=${latchedMachineId}, intervalMs=${effIntervalMs}, ttl=${latchedTtlSeconds}s${latchedLeaseId ? `, leaseId=${latchedLeaseId}` : ', deferred=true'}).`
    );
  }
  return controller;
}
